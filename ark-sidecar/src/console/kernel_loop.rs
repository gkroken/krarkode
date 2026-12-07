// Async event loop for console mode.
//
// Bridges the blocking reedline loop with the Jupyter kernel via
// tokio::select! over shell, iopub, heartbeat, and request channels.
// Completion is handled directly by LspCompleter over TCP,
// so this loop manages execute requests, output, and disconnect detection.

use anyhow::{Context, Result};
use std::sync::mpsc as std_mpsc;
use std::time::Duration;
use tracing::{debug, error, warn};

use runtimelib::{
    ClientControlConnection, ClientIoPubConnection, ExecuteRequest, ExecutionState, InputReply,
    InterruptRequest, JupyterMessage, JupyterMessageContent, ReplyStatus, UnknownMessage,
};
use serde_json::Value;

use crate::connection::{create_shell_connection_as, create_stdin_connection_as, new_peer_identity};

use super::ui_rpc::{rpc_error, UiRpcClient, METHOD_NOT_FOUND};
use crate::heartbeat::{spawn_heartbeat_monitor, stop_heartbeat_monitor};

use super::output::{format_iopub_content, kernel_disconnect_message, ConsoleUiEvent};

const EXIT_AFTER_EXEC_TIMEOUT: Duration = Duration::from_secs(5);

/// Request sent from the reedline loop to the kernel loop.
pub(crate) enum ConsoleRequest {
    /// Execute R code; with where it came from in a file, as Positron sends it
    /// (`{"uri", "range"}`), Ark puts that file's breakpoints into it.
    Execute(String, Option<Value>),
    /// Execute R code and then exit the console (used for confirmed q()/quit()).
    ExecuteAndExit(String),
    /// Exit the console.
    Exit,
    /// The user's answer to the kernel's pending input_request.
    InputReply(String),
}

/// What the console should do with the kernel's stdin requests that it can't answer
/// itself. Kept out of the loop so it can be tested.
pub(crate) fn rpc_unavailable_reply(method: &str) -> Value {
    rpc_error(
        METHOD_NOT_FOUND,
        &format!("The front end can't answer `{method}`: the console has no connection to the extension"),
    )
}

/// An execute_request that lets the kernel ask for input on the stdin channel, with
/// the code's location in a file when it has one.
pub(crate) fn console_execute_request(code: String, location: Option<Value>) -> ExecuteRequest {
    let mut request = ExecuteRequest::new(code);
    request.allow_stdin = true;
    request.positron = location.map(|l| serde_json::json!({ "code_location": l }));
    request
}

/// Run the async kernel event loop.
///
/// This function coordinates between:
/// - `request_rx`: execute/exit requests from the reedline loop
/// - `ui_event_tx`: real-time execution output and disconnect events back to the reedline loop
/// - Jupyter shell/iopub/control sockets
pub(crate) async fn run_kernel_loop(
    connection_info: &runtimelib::ConnectionInfo,
    session_id: &str,
    mut iopub: ClientIoPubConnection,
    mut request_rx: tokio::sync::mpsc::Receiver<ConsoleRequest>,
    ui_event_tx: std_mpsc::Sender<ConsoleUiEvent>,
    mut control: ClientControlConnection,
    mut interrupt_rx: tokio::sync::mpsc::Receiver<()>,
    ui_rpc: Option<UiRpcClient>,
) -> Result<()> {
    debug!("Console kernel_loop: connecting to kernel");

    // The kernel sends stdin requests to the identity that sent the execute_request,
    // so shell and stdin share one.
    let identity = new_peer_identity();
    let mut shell = create_shell_connection_as(connection_info, session_id, &identity)
        .await
        .context("Failed to connect shell")?;
    let mut stdin = create_stdin_connection_as(connection_info, session_id, &identity)
        .await
        .context("Failed to connect stdin")?;

    // The kernel's pending stdin request, if any. Kernel and front end take turns on
    // stdin: one request, one reply. A reply sent after the kernel stopped waiting
    // (an interrupt) would be taken as the answer to its next request, so replies go
    // only while the request is still pending.
    let mut pending_input: Option<JupyterMessage> = None;
    let mut pending_rpc: Option<JupyterMessage> = None;
    // The id of pending_rpc's request to the extension, to cancel it if R stops waiting.
    let mut pending_rpc_call: Option<u64> = None;
    let (rpc_done_tx, mut rpc_done_rx) = tokio::sync::mpsc::unbounded_channel::<(String, Value)>();

    let (mut heartbeat_disconnect_rx, heartbeat_handle) =
        spawn_heartbeat_monitor(connection_info.clone());

    debug!("Console kernel_loop: connected, entering event loop");

    // Track the current execute_request msg_id to correlate iopub output
    let mut current_exec_msg_id: Option<String> = None;
    // An execution is done once the kernel is idle and its execute_reply (which can
    // carry pager text) has come; the two arrive on different sockets, in either order.
    let mut completion = ExecCompletion::default();
    // Whether to exit after the current execution completes (for q()/quit())
    let mut exit_after_exec = false;
    // Deadline for exit timeout — when q() kills Ark, ZMQ SUB sockets hang
    // forever (no close notification), so we need a safety timeout.
    let mut exit_deadline: Option<tokio::time::Instant> = None;

    loop {
        tokio::select! {
            // Handle execute/exit requests from the reedline loop
            request = request_rx.recv() => {
                match request {
                    Some(ConsoleRequest::ExecuteAndExit(code)) => {
                        exit_after_exec = true;
                        exit_deadline = Some(
                            tokio::time::Instant::now() + EXIT_AFTER_EXEC_TIMEOUT,
                        );
                        debug!(code_len = code.len(), exit_after = true, "Console kernel_loop: execute-and-exit request");
                        let execute_request = console_execute_request(code, None);
                        let message = JupyterMessage::new(execute_request, None);
                        let msg_id = message.header.msg_id.clone();
                        completion.started(&msg_id);
                        current_exec_msg_id = Some(msg_id);
                        if let Err(err) = shell.send(message).await {
                            error!(error = ?err, "Console kernel_loop: failed to send execute_request");
                            if handle_transport_disconnect(
                                &ui_event_tx,
                                "execute_request send failed",
                                &err,
                                current_exec_msg_id.is_some(),
                            ) {
                                break;
                            }
                            let _ = ui_event_tx.send(ConsoleUiEvent::Output(
                                format!("Error sending execute request: {}\n", err),
                            ));
                            let _ = ui_event_tx.send(ConsoleUiEvent::ExecutionDone);
                            break;
                        }
                    }
                    Some(ConsoleRequest::Execute(code, location)) => {
                        debug!(code_len = code.len(), "Console kernel_loop: execute request");
                        let execute_request = console_execute_request(code, location);
                        let message = JupyterMessage::new(execute_request, None);
                        let msg_id = message.header.msg_id.clone();
                        completion.started(&msg_id);
                        current_exec_msg_id = Some(msg_id);
                        if let Err(err) = shell.send(message).await {
                            error!(error = ?err, "Console kernel_loop: failed to send execute_request");
                            if handle_transport_disconnect(
                                &ui_event_tx,
                                "execute_request send failed",
                                &err,
                                current_exec_msg_id.is_some(),
                            ) {
                                break;
                            }
                            let _ = ui_event_tx.send(ConsoleUiEvent::Output(
                                format!("Error sending execute request: {}\n", err),
                            ));
                            let _ = ui_event_tx.send(ConsoleUiEvent::ExecutionDone);
                        }
                    }
                    Some(ConsoleRequest::InputReply(value)) => {
                        let Some(request) = pending_input.take() else {
                            debug!("Console kernel_loop: dropped input reply (the kernel no longer waits)");
                            continue;
                        };
                        let reply = InputReply { value, status: ReplyStatus::Ok, error: None };
                        if let Err(err) = stdin.send(reply.as_child_of(&request)).await {
                            warn!(error = ?err, "Console kernel_loop: failed to send input_reply");
                        }
                    }
                    Some(ConsoleRequest::Exit) | None => {
                        debug!("Console kernel_loop: exit requested");
                        break;
                    }
                }
            }

            // Requests from the kernel on the stdin channel
            stdin_result = stdin.read() => {
                match stdin_result {
                    Ok(message) => match &message.content {
                        JupyterMessageContent::InputRequest(request) => {
                            debug!(password = request.password, "Console kernel_loop: input_request");
                            let _ = ui_event_tx.send(ConsoleUiEvent::InputRequest {
                                prompt: request.prompt.clone(),
                                password: request.password,
                            });
                            pending_input = Some(message);
                        }
                        JupyterMessageContent::UnknownMessage(unknown) if unknown.msg_type == "rpc_request" => {
                            let method = unknown.content.get("method").and_then(Value::as_str).unwrap_or("").to_string();
                            let params = unknown.content.get("params").cloned().unwrap_or(Value::Null);
                            debug!(method = %method, "Console kernel_loop: rpc_request");
                            let msg_id = message.header.msg_id.clone();
                            pending_rpc = Some(message);
                            match &ui_rpc {
                                Some(client) => {
                                    let (call_id, answer) = client.call_with_id(&method, params);
                                    pending_rpc_call = Some(call_id);
                                    let done_tx = rpc_done_tx.clone();
                                    tokio::spawn(async move {
                                        let content = answer.await.unwrap_or_else(|_| {
                                            rpc_error(super::ui_rpc::INTERNAL_ERROR, "The request to the extension was dropped")
                                        });
                                        let _ = done_tx.send((msg_id, content));
                                    });
                                }
                                None => {
                                    let _ = rpc_done_tx.send((msg_id, rpc_unavailable_reply(&method)));
                                }
                            }
                        }
                        other => {
                            debug!(msg_type = %other.message_type(), "Console kernel_loop: ignoring stdin message");
                        }
                    },
                    Err(err) => {
                        warn!(error = ?err, "Console kernel_loop: stdin read error");
                        if handle_transport_disconnect(&ui_event_tx, "stdin read failed", &err, current_exec_msg_id.is_some()) {
                            break;
                        }
                    }
                }
            }

            // The extension's answer to a front-end request
            Some((msg_id, content)) = rpc_done_rx.recv() => {
                match pending_rpc.take() {
                    Some(request) if request.header.msg_id == msg_id => {
                        pending_rpc_call = None;
                        let reply = UnknownMessage { msg_type: "rpc_reply".to_string(), content };
                        if let Err(err) = stdin.send(reply.as_child_of(&request)).await {
                            warn!(error = ?err, "Console kernel_loop: failed to send rpc_reply");
                        }
                    }
                    other => {
                        debug!("Console kernel_loop: dropped an rpc answer (the kernel no longer waits)");
                        pending_rpc = other;
                    }
                }
            }

            disconnect_reason = heartbeat_disconnect_rx.recv() => {
                if let Some(disconnect_reason) = disconnect_reason {
                    warn!(
                        reason = %disconnect_reason,
                        execution_in_progress = current_exec_msg_id.is_some(),
                        "Console kernel_loop: heartbeat confirmed kernel disconnect"
                    );
                    let _ = ui_event_tx.send(ConsoleUiEvent::KernelDisconnected(
                        kernel_disconnect_message(),
                    ));
                    break;
                }
            }

            // Handle interrupt signals (Ctrl+C during execution)
            _ = interrupt_rx.recv() => {
                if exit_after_exec {
                    // Ark is likely dead after q(), no point sending interrupt
                    debug!("Console kernel_loop: interrupt during exit-after-exec, breaking immediately");
                    let _ = ui_event_tx.send(ConsoleUiEvent::ExecutionDone);
                    break;
                }
                // The kernel stops waiting for stdin when interrupted.
                if pending_input.take().is_some() {
                    let _ = ui_event_tx.send(ConsoleUiEvent::InputCancelled);
                }
                pending_rpc = None;
                cancel_rpc_call(&ui_rpc, &mut pending_rpc_call);
                if current_exec_msg_id.is_some() {
                    debug!("Console kernel_loop: sending InterruptRequest to kernel");
                    let interrupt = InterruptRequest {};
                    let message = JupyterMessage::new(interrupt, None);
                    if let Err(err) = control.send(message).await {
                        warn!(error = ?err, "Console kernel_loop: failed to send InterruptRequest");
                        if handle_transport_disconnect(
                            &ui_event_tx,
                            "interrupt send failed",
                            &err,
                            true,
                        ) {
                            break;
                        }
                    }
                } else {
                    debug!("Console kernel_loop: interrupt received but no execution in progress");
                }
            }

            // Handle iopub messages from the kernel
            iopub_result = iopub.read() => {
                match iopub_result {
                    Ok(message) => {
                        let parent_msg_id = message
                            .parent_header
                            .as_ref()
                            .map(|h| h.msg_id.as_str());

                        debug!(
                            msg_type = %message.content.message_type(),
                            parent = ?parent_msg_id,
                            "Console kernel_loop: iopub message"
                        );

                        // Check if this message belongs to our current execution
                        let is_our_exec = current_exec_msg_id.is_some()
                            && current_exec_msg_id.as_deref() == parent_msg_id;

                        // Handle status changes
                        if let JupyterMessageContent::Status(status) = &message.content {
                            if is_our_exec && status.execution_state == ExecutionState::Idle {
                                debug!("Console kernel_loop: execution idle");
                                current_exec_msg_id = None;
                                if pending_input.take().is_some() {
                                    let _ = ui_event_tx.send(ConsoleUiEvent::InputCancelled);
                                }
                                pending_rpc = None;
                                cancel_rpc_call(&ui_rpc, &mut pending_rpc_call);
                                if !completion.idle() {
                                    debug!("Console kernel_loop: idle, waiting for execute_reply");
                                    continue;
                                }
                                let _ = ui_event_tx.send(ConsoleUiEvent::ExecutionDone);
                                if exit_after_exec {
                                    debug!("Console kernel_loop: exit_after_exec set, breaking");
                                    break;
                                }
                                continue;
                            }
                        }

                        // The kernel's prompt (Ark's prompt_state), whoever's execution.
                        if let Some((input, continuation)) = super::output::prompt_state(&message.content) {
                            let _ = ui_event_tx.send(ConsoleUiEvent::PromptChanged { input, continuation });
                            continue;
                        }

                        // Format and send displayable output: a notebook's as it is.
                        if is_our_exec && super::output::notebook_mode() {
                            if let Some(event) = super::output::notebook_event(&message.content) {
                                let _ = ui_event_tx.send(ConsoleUiEvent::Notebook(event));
                            }
                        } else if is_our_exec {
                            if let Some(text) = format_iopub_content(&message.content) {
                                let _ = ui_event_tx.send(ConsoleUiEvent::Output(text));
                            }
                        }
                    }
                    Err(err) => {
                        let err_text = format!("{err:?}");
                        // Ignore comm_close missing data errors (known runtimelib issue)
                        if is_comm_close_missing_data(&err_text) {
                            debug!(error = ?err, "Console kernel_loop: ignoring comm_close without data");
                            continue;
                        }
                        error!(error = ?err, "Console kernel_loop: iopub read error");
                        if handle_transport_disconnect(
                            &ui_event_tx,
                            "iopub read failed",
                            &err,
                            current_exec_msg_id.is_some(),
                        ) {
                            break;
                        }
                        break;
                    }
                }
            }

            // Handle shell replies (execute_reply, etc.)
            shell_result = shell.read() => {
                match shell_result {
                    Ok(message) => {
                        debug!(
                            msg_type = %message.content.message_type(),
                            "Console kernel_loop: shell reply"
                        );

                        let parent = message.parent_header.as_ref().map(|h| h.msg_id.clone());
                        match message.content {
                            JupyterMessageContent::ExecuteReply(ref reply) => {
                                // Output comes via iopub; the reply carries only pager text
                                // (IPython's `len?`), shown like output, before `done`
                                // (krarkode-6d7c2e2-F1).
                                debug!("Console kernel_loop: execute_reply received");
                                let Some(finish) = completion.replied(parent.as_deref()) else {
                                    debug!("Console kernel_loop: execute_reply for another request");
                                    continue;
                                };
                                if let Some(text) = super::output::page_text(reply) {
                                    let _ = ui_event_tx.send(ConsoleUiEvent::Output(text));
                                }
                                if finish {
                                    let _ = ui_event_tx.send(ConsoleUiEvent::ExecutionDone);
                                    if exit_after_exec {
                                        debug!("Console kernel_loop: exit_after_exec set, breaking");
                                        break;
                                    }
                                }
                            }
                            _ => {
                                debug!(
                                    msg_type = %message.content.message_type(),
                                    "Console kernel_loop: ignoring shell message"
                                );
                            }
                        }
                    }
                    Err(err) => {
                        warn!(error = ?err, "Console kernel_loop: shell read error");
                        if handle_transport_disconnect(
                            &ui_event_tx,
                            "shell read failed",
                            &err,
                            current_exec_msg_id.is_some(),
                        ) {
                            break;
                        }
                        // Shell decode errors can be non-fatal with Ark replies, so continue.
                    }
                }
            }

            // Safety timeout after q()/quit() — when Ark dies, ZMQ PUB/SUB
            // sockets never signal disconnection, so iopub.read() hangs forever.
            // This timeout ensures the console exits cleanly.
            _ = async {
                match exit_deadline {
                    Some(deadline) => tokio::time::sleep_until(deadline).await,
                    None => std::future::pending::<()>().await,
                }
            } => {
                warn!("Console kernel_loop: exit timeout after q(), kernel likely terminated");
                let _ = ui_event_tx.send(ConsoleUiEvent::ExecutionDone);
                break;
            }
        }
    }

    stop_heartbeat_monitor(heartbeat_handle);
    debug!("Console kernel_loop: exiting");
    Ok(())
}

/// R stopped waiting for a front-end request: the extension closes its box.
fn cancel_rpc_call(ui_rpc: &Option<UiRpcClient>, pending_rpc_call: &mut Option<u64>) {
    if let (Some(client), Some(id)) = (ui_rpc, pending_rpc_call.take()) {
        client.cancel(id);
    }
}

fn handle_transport_disconnect<E: std::fmt::Debug>(
    ui_event_tx: &std_mpsc::Sender<ConsoleUiEvent>,
    operation: &str,
    err: &E,
    execution_in_progress: bool,
) -> bool {
    let err_text = format!("{err:?}");
    if !is_transport_disconnect_error(&err_text) {
        return false;
    }

    warn!(
        operation = operation,
        execution_in_progress = execution_in_progress,
        error = %err_text,
        "Console kernel_loop: transport error confirms kernel disconnect"
    );
    let _ = ui_event_tx.send(ConsoleUiEvent::KernelDisconnected(
        kernel_disconnect_message(),
    ));
    true
}

fn is_comm_close_missing_data(err_text: &str) -> bool {
    err_text.contains("comm_close") && err_text.contains("missing field `data`")
}

fn is_transport_disconnect_error(err_text: &str) -> bool {
    [
        "Broken pipe",
        "Not connected to peers",
        "Connection reset by peer",
        "Connection refused",
        "Network is unreachable",
        "NoMessage",
        "No message received",
        "Server disconnected",
    ]
    .iter()
    .any(|needle| err_text.contains(needle))
}

/// When an execution is done: the kernel has gone idle and its execute_reply has come.
/// Jupyter sends them on different sockets (iopub, shell), in no fixed order; the reply
/// can carry pager text (IPython's `len?`) that must show before `done`.
#[derive(Debug, Default)]
struct ExecCompletion {
    /// The request whose execute_reply hasn't come yet.
    awaiting_reply: Option<String>,
    /// The kernel went idle before that reply: `done` waits for it.
    idle_seen: bool,
}

impl ExecCompletion {
    fn started(&mut self, msg_id: &str) {
        self.awaiting_reply = Some(msg_id.to_string());
        self.idle_seen = false;
    }

    /// The current execution went idle; true if it is done now (its reply came first).
    fn idle(&mut self) -> bool {
        if self.awaiting_reply.is_some() {
            self.idle_seen = true;
            false
        } else {
            true
        }
    }

    /// An execute_reply for `parent`: None if it isn't the awaited one, else whether the
    /// execution is done now (it had gone idle already).
    fn replied(&mut self, parent: Option<&str>) -> Option<bool> {
        if parent.is_none() || self.awaiting_reply.as_deref() != parent {
            return None;
        }
        self.awaiting_reply = None;
        Some(std::mem::take(&mut self.idle_seen))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn done_waits_for_both_idle_and_the_reply_in_either_order() {
        let mut c = ExecCompletion::default();
        c.started("a");
        assert_eq!(c.replied(Some("a")), Some(false)); // reply first
        assert!(c.idle()); // then idle: done
        c.started("b");
        assert!(!c.idle()); // idle first: wait
        assert_eq!(c.replied(Some("old")), None); // another request's reply: ignored
        assert_eq!(c.replied(Some("b")), Some(true)); // the reply: done now
        assert_eq!(c.replied(Some("b")), None); // only once
    }

    #[test]
    fn none_exec_id_does_not_match_none_parent() {
        let current_exec_msg_id: Option<String> = None;
        let parent_msg_id: Option<&str> = None;
        let is_our_exec =
            current_exec_msg_id.is_some() && current_exec_msg_id.as_deref() == parent_msg_id;
        assert!(
            !is_our_exec,
            "None exec_msg_id must not match None parent_msg_id"
        );
    }

    #[test]
    fn matching_exec_id_matches_parent() {
        let current_exec_msg_id: Option<String> = Some("msg-123".to_string());
        let parent_msg_id: Option<&str> = Some("msg-123");
        let is_our_exec =
            current_exec_msg_id.is_some() && current_exec_msg_id.as_deref() == parent_msg_id;
        assert!(is_our_exec);
    }

    #[test]
    fn some_exec_id_does_not_match_none_parent() {
        let current_exec_msg_id: Option<String> = Some("msg-123".to_string());
        let parent_msg_id: Option<&str> = None;
        let is_our_exec =
            current_exec_msg_id.is_some() && current_exec_msg_id.as_deref() == parent_msg_id;
        assert!(!is_our_exec);
    }

    #[test]
    fn transport_disconnect_error_matches_known_patterns() {
        assert!(is_transport_disconnect_error("Broken pipe (os error 32)"));
        assert!(is_transport_disconnect_error(
            "Not connected to peers. Unable to send messages"
        ));
        assert!(is_transport_disconnect_error("ZmqError(NoMessage)"));
        assert!(is_transport_disconnect_error("No message received"));
        assert!(!is_transport_disconnect_error(
            "missing field `execution_count`"
        ));
    }
}
