mod completer;
mod highlighter;
mod history;
mod input;
mod kernel_query;
mod kernel_loop;
mod output;
mod r_parser;
mod reedline_loop;
mod repl;
mod ui_rpc;
mod validator;

use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result};
use runtimelib::{
    create_client_iopub_connection, ClientIoPubConnection, ConnectionInfo, ExecuteRequest,
    ExecutionState, JupyterMessage, JupyterMessageContent,
};
use std::sync::mpsc as std_mpsc;
use tokio::signal::unix::{signal, SignalKind};
use tracing::{debug, info, warn};
use uuid::Uuid;

use crate::connection::{
    create_control_connection, create_shell_connection, send_comm_open, wait_for_comm_port,
    wait_for_kernel_info,
};
use crate::lsp_client::LspClient;
use kernel_loop::{run_kernel_loop, ConsoleRequest};
pub(crate) use repl::run_repl;

/// Run the interactive R console.
///
/// Sets up channels between the blocking reedline loop and the async
/// kernel event loop, then runs both concurrently. Optionally initializes
/// an LSP client for tab completion.
pub(crate) async fn run_console(
    connection_info: &ConnectionInfo,
    session_id: &str,
    r_binary_path: Option<&str>,
    ui_rpc_socket: Option<&str>,
) -> Result<()> {
    info!(mode = "console", "Sidecar: starting console mode");

    // Where the extension answers the kernel's front-end requests (ui_rpc.rs).
    let ui_rpc = match ui_rpc_socket {
        Some(path) => match ui_rpc::UiRpcClient::connect(path).await {
            Ok(client) => Some(client),
            Err(err) => {
                warn!(error = ?err, "Console: no UI RPC connection; front-end requests get an error reply");
                None
            }
        },
        None => None,
    };

    // --- Single shared iopub connection ---
    // Create once and reuse across LSP init, R version query, and the main kernel loop.
    // Multiple ZMQ SUB connections would each send a subscription message to Ark's IOPub,
    // but Ark only expects one (JEP 65), logging errors for subsequent subscriptions.
    let mut iopub = create_client_iopub_connection(connection_info, "", session_id)
        .await
        .context("Failed to connect iopub")?;

    // --- LSP Initialization (best-effort) ---
    let lsp_client = match init_lsp(connection_info, session_id, &mut iopub).await {
        Ok(client) => {
            info!("Console: LSP client initialized, completion enabled");
            Some(Arc::new(client))
        }
        Err(err) => {
            warn!(error = ?err, "Console: failed to initialize LSP, completion disabled");
            None
        }
    };

    // --- Query R version (best-effort) ---
    let r_version = match query_r_version(connection_info, session_id, &mut iopub).await {
        Ok(version) => {
            info!(version = %version, "Console: R version queried");
            Some(version)
        }
        Err(err) => {
            warn!(error = ?err, "Console: failed to query R version");
            None
        }
    };

    // --- Control channel for interrupt/shutdown ---
    let control = create_control_connection(connection_info, session_id)
        .await
        .context("Failed to connect control socket")?;

    // --- SIGINT handler ---
    // Register synchronously so the default SIGINT action (terminate process)
    // is replaced BEFORE the reedline loop starts. Previously this was inside
    // tokio::spawn, creating a race where SIGINT could arrive before the
    // spawned task was polled — killing the sidecar instead of interrupting Ark.
    let mut sigint =
        signal(SignalKind::interrupt()).context("Failed to register SIGINT handler")?;
    debug!("Console: SIGINT handler registered");

    let (interrupt_tx, interrupt_rx) = tokio::sync::mpsc::channel::<()>(4);
    // Ctrl+C while the console reads a prompt's answer (raw mode: no SIGINT).
    let input_interrupt_tx = interrupt_tx.clone();
    tokio::spawn(async move {
        loop {
            sigint.recv().await;
            debug!("Console: SIGINT received, forwarding to kernel loop");
            if interrupt_tx.send(()).await.is_err() {
                debug!("Console: interrupt channel closed, SIGINT handler exiting");
                break;
            }
        }
    });

    // Channel: reedline -> kernel (execute/exit requests)
    let (request_tx, request_rx) = tokio::sync::mpsc::channel::<ConsoleRequest>(16);

    // Channel: kernel -> reedline (execution output + disconnect events)
    let (ui_event_tx, ui_event_rx) = std_mpsc::channel();

    // Clone connection info for the blocking task
    let conn_info = connection_info.clone();
    let sess_id = session_id.to_string();
    let runtime_handle = tokio::runtime::Handle::current();
    let r_binary_path_owned = r_binary_path.map(|s| s.to_string());

    // Spawn the blocking reedline loop
    let reedline_handle = tokio::task::spawn_blocking(move || {
        reedline_loop::run_reedline_loop(
            request_tx,
            ui_event_rx,
            lsp_client,
            runtime_handle,
            r_version,
            r_binary_path_owned,
            input_interrupt_tx,
        );
    });

    // Run the async kernel loop (in the current task)
    // Pass the shared iopub connection — no new SUB socket created.
    let kernel_result = run_kernel_loop(
        &conn_info,
        &sess_id,
        iopub,
        request_rx,
        ui_event_tx,
        control,
        interrupt_rx,
        ui_rpc,
    )
    .await;

    // Wait for reedline to finish
    let _ = reedline_handle.await;

    debug!("Console mode: finished");

    kernel_result
}

/// Query the R version string from the kernel by executing `cat(R.version.string)`.
///
/// Uses the shared iopub connection and a temporary shell connection.
async fn query_r_version(
    connection_info: &ConnectionInfo,
    session_id: &str,
    iopub: &mut ClientIoPubConnection,
) -> Result<String> {
    debug!("Console: querying R version from kernel");

    let mut shell = create_shell_connection(connection_info, session_id)
        .await
        .context("Failed to connect shell for R version query")?;

    // Execute cat(R.version.string) to get clean stdout output
    let execute_request = ExecuteRequest::new("cat(R.version.string)".to_string());
    let message = JupyterMessage::new(execute_request, None);
    let msg_id = message.header.msg_id.clone();
    shell
        .send(message)
        .await
        .context("Failed to send R version execute request")?;

    let mut version_output = String::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);

    loop {
        let remaining = deadline - tokio::time::Instant::now();
        if remaining.is_zero() {
            break;
        }

        match tokio::time::timeout(remaining, iopub.read()).await {
            Ok(Ok(message)) => {
                let parent_match = message
                    .parent_header
                    .as_ref()
                    .map(|h| h.msg_id == msg_id)
                    .unwrap_or(false);

                if !parent_match {
                    continue;
                }

                match &message.content {
                    JupyterMessageContent::StreamContent(stream) => {
                        version_output.push_str(&stream.text);
                    }
                    JupyterMessageContent::Status(status) => {
                        if status.execution_state == ExecutionState::Idle {
                            break;
                        }
                    }
                    _ => {}
                }
            }
            Ok(Err(err)) => {
                // Ignore comm_close errors
                let err_str = format!("{err:?}");
                if err_str.contains("comm_close") && err_str.contains("missing field `data`") {
                    continue;
                }
                debug!(error = ?err, "Console: iopub error during R version query");
                break;
            }
            Err(_) => {
                debug!("Console: timeout waiting for R version");
                break;
            }
        }
    }

    let version = version_output.trim().to_string();
    if version.is_empty() {
        anyhow::bail!("Empty R version response");
    }
    Ok(version)
    // shell connection dropped here; iopub is borrowed, not owned
}

/// Initialize the LSP client by negotiating with Ark via the Jupyter comm protocol.
///
/// Uses the shared iopub connection and a temporary shell connection for the comm
/// handshake, then connects to the LSP TCP server and performs LSP initialization.
async fn init_lsp(
    connection_info: &ConnectionInfo,
    session_id: &str,
    iopub: &mut ClientIoPubConnection,
) -> Result<LspClient> {
    let ip_address = &connection_info.ip;
    debug!(ip = %ip_address, "Console: initializing LSP client");

    // Create temporary shell connection for the comm handshake
    let mut shell = create_shell_connection(connection_info, session_id)
        .await
        .context("Failed to connect shell for LSP init")?;
    // Not before R has started: Ark can crash on a comm opened earlier.
    if let Err(err) = wait_for_kernel_info(&mut shell, Duration::from_secs(60)).await {
        warn!(error = %err, "Console: no kernel_info reply; opening the LSP comm anyway");
    }

    // Send comm_open for LSP target
    let comm_id = Uuid::new_v4().to_string();
    send_comm_open(&mut shell, &comm_id, ip_address).await?;
    info!(comm_id = %comm_id, ip = %ip_address, "Console: sent LSP comm_open");

    // Wait for port from kernel
    let port = wait_for_comm_port(iopub, &comm_id, Duration::from_millis(10_000)).await?;
    info!(port = port, "Console: received LSP port");

    // Connect to LSP server and initialize
    let client = LspClient::connect(ip_address, port).await?;
    client.initialize().await?;

    info!("Console: LSP client ready");
    Ok(client)
    // shell connection dropped here; iopub is borrowed, not owned
}
