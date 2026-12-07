use anyhow::{anyhow, Context, Result};
use serde_json::{Map, Value};
use std::fs;
use std::str::FromStr;
use std::time::{Duration, Instant};
use uuid::Uuid;
use zeromq::util::PeerIdentity;
use zeromq::{DealerSocket, Socket as ZmqSocket, SocketOptions};

use runtimelib::{
    CommId, CommOpen, Connection, ConnectionInfo, ExecutionState, JupyterMessage,
    JupyterMessageContent, KernelInfoRequest,
};

use crate::types::{
    DATA_EXPLORER_COMM_TARGET, HELP_COMM_TARGET, LSP_COMM_TARGET, UI_COMM_TARGET,
    VARIABLES_COMM_TARGET,
};
use tracing::debug;

pub(crate) fn read_connection(path: &str) -> Result<ConnectionInfo> {
    let content = fs::read_to_string(path)?;
    let info: ConnectionInfo = serde_json::from_str(&content)?;
    Ok(info)
}

pub(crate) async fn send_comm_open(
    shell: &mut runtimelib::ClientShellConnection,
    comm_id: &str,
    ip_address: &str,
) -> Result<()> {
    let mut data = Map::new();
    data.insert(
        "ip_address".to_string(),
        Value::String(ip_address.to_string()),
    );
    let comm_open = CommOpen {
        comm_id: CommId(comm_id.to_string()),
        target_name: LSP_COMM_TARGET.to_string(),
        data,
        target_module: None,
    };
    let message = JupyterMessage::new(comm_open, None);
    shell
        .send(message)
        .await
        .context("Failed to send comm_open")
}

/// Sends kernel_info_request and waits for its reply. Ark answers only once R has
/// started (Jupyter frontends wait for this reply before anything else); a comm_open it
/// gets before then can crash it (Ark 0.1.242 panics in `Console::on_main_thread` on a
/// help comm opened that early). A reply that doesn't parse still counts: Ark's
/// kernel_info_reply may lack fields runtimelib expects.
pub(crate) async fn wait_for_kernel_info(
    shell: &mut runtimelib::ClientShellConnection,
    timeout: Duration,
) -> Result<()> {
    let message = JupyterMessage::new(KernelInfoRequest {}, None);
    let msg_id = message.header.msg_id.clone();
    shell
        .send(message)
        .await
        .context("Failed to send kernel_info_request")?;
    let deadline = Instant::now() + timeout;
    loop {
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .unwrap_or(Duration::from_millis(0));
        if remaining.is_zero() {
            return Err(anyhow!("Timed out waiting for kernel response"));
        }
        match tokio::time::timeout(remaining, shell.read()).await {
            Ok(Ok(msg)) => {
                if msg.parent_header.as_ref().map(|h| h.msg_id.as_str()) == Some(&msg_id) {
                    return Ok(());
                }
            }
            Ok(Err(e)) => {
                debug!(error = %e, "Sidecar: ignoring shell read error");
                return Ok(());
            }
            Err(_) => return Err(anyhow!("Timed out waiting for kernel response")),
        }
    }
}

pub(crate) async fn send_help_comm_open(
    shell: &mut runtimelib::ClientShellConnection,
    comm_id: &str,
) -> Result<()> {
    let comm_open = CommOpen {
        comm_id: CommId(comm_id.to_string()),
        target_name: HELP_COMM_TARGET.to_string(),
        data: Map::new(),
        target_module: None,
    };
    let message = JupyterMessage::new(comm_open, None);
    shell
        .send(message)
        .await
        .context("Failed to send help comm_open")
}

pub(crate) async fn send_ui_comm_open(
    shell: &mut runtimelib::ClientShellConnection,
    comm_id: &str,
) -> Result<()> {
    let comm_open = CommOpen {
        comm_id: CommId(comm_id.to_string()),
        target_name: UI_COMM_TARGET.to_string(),
        data: Map::new(),
        target_module: None,
    };
    let message = JupyterMessage::new(comm_open, None);
    shell
        .send(message)
        .await
        .context("Failed to send UI comm_open")
}

pub(crate) async fn send_variables_comm_open(
    shell: &mut runtimelib::ClientShellConnection,
    comm_id: &str,
) -> Result<()> {
    let comm_open = CommOpen {
        comm_id: CommId(comm_id.to_string()),
        target_name: VARIABLES_COMM_TARGET.to_string(),
        data: Map::new(),
        target_module: None,
    };
    let message = JupyterMessage::new(comm_open, None);
    shell
        .send(message)
        .await
        .context("Failed to send variables comm_open")
}

pub(crate) async fn send_data_explorer_comm_open(
    shell: &mut runtimelib::ClientShellConnection,
    comm_id: &str,
) -> Result<()> {
    let comm_open = CommOpen {
        comm_id: CommId(comm_id.to_string()),
        target_name: DATA_EXPLORER_COMM_TARGET.to_string(),
        data: Map::new(),
        target_module: None,
    };
    let message = JupyterMessage::new(comm_open, None);
    shell
        .send(message)
        .await
        .context("Failed to send data explorer comm_open")
}

pub(crate) async fn create_shell_connection(
    connection_info: &ConnectionInfo,
    session_id: &str,
) -> Result<runtimelib::ClientShellConnection> {
    create_shell_connection_as(connection_info, session_id, &new_peer_identity()).await
}

/// A fresh ZeroMQ peer identity for a client socket.
pub(crate) fn new_peer_identity() -> String {
    format!("sidecar-{}", Uuid::new_v4())
}

/// A shell socket with the given peer identity. The kernel sends its stdin requests
/// (input_request, rpc_request) for an execute_request to the identity that sent it,
/// so a client that answers them connects its stdin socket with the same identity
/// (`create_stdin_connection_as`).
pub(crate) async fn create_shell_connection_as(
    connection_info: &ConnectionInfo,
    session_id: &str,
    identity: &str,
) -> Result<runtimelib::ClientShellConnection> {
    let mut options = SocketOptions::default();
    options.peer_identity(
        PeerIdentity::from_str(identity).context("Failed to create peer identity")?,
    );

    let mut socket = DealerSocket::with_options(options);
    socket
        .connect(&connection_info.shell_url())
        .await
        .context("Failed to connect shell socket")?;

    Ok(Connection::new(socket, &connection_info.key, session_id))
}

/// The stdin socket, with the same peer identity as the shell socket whose
/// execute_requests it answers for.
pub(crate) async fn create_stdin_connection_as(
    connection_info: &ConnectionInfo,
    session_id: &str,
    identity: &str,
) -> Result<runtimelib::ClientStdinConnection> {
    let mut options = SocketOptions::default();
    options.peer_identity(
        PeerIdentity::from_str(identity).context("Failed to create stdin peer identity")?,
    );

    let mut socket = DealerSocket::with_options(options);
    socket
        .connect(&connection_info.stdin_url())
        .await
        .context("Failed to connect stdin socket")?;

    Ok(Connection::new(socket, &connection_info.key, session_id))
}

pub(crate) async fn create_control_connection(
    connection_info: &ConnectionInfo,
    session_id: &str,
) -> Result<runtimelib::ClientControlConnection> {
    let mut options = SocketOptions::default();
    let identity = PeerIdentity::from_str(&format!("sidecar-ctrl-{}", Uuid::new_v4()))
        .context("Failed to create control peer identity")?;
    options.peer_identity(identity);

    let mut socket = DealerSocket::with_options(options);
    socket
        .connect(&connection_info.control_url())
        .await
        .context("Failed to connect control socket")?;

    Ok(Connection::new(socket, &connection_info.key, session_id))
}

pub(crate) async fn wait_for_iopub_idle(
    iopub: &mut runtimelib::ClientIoPubConnection,
    msg_id: &str,
    timeout: Duration,
) -> Result<()> {
    let deadline = Instant::now() + timeout;
    loop {
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .unwrap_or(Duration::from_millis(0));
        if remaining.is_zero() {
            return Err(anyhow!("Timed out waiting for iopub idle"));
        }
        let message = match tokio::time::timeout(remaining, iopub.read()).await {
            Ok(Ok(message)) => message,
            Ok(Err(err)) => {
                if is_comm_close_missing_data(&err) {
                    debug!(error = ?err, "Ignoring comm_close without data");
                    continue;
                }
                return Err(err).context("Failed to read iopub message");
            }
            Err(_) => return Err(anyhow!("Timed out waiting for iopub idle")),
        };
        if message.parent_header.as_ref().map(|h| h.msg_id.as_str()) != Some(msg_id) {
            continue;
        }
        if let JupyterMessageContent::Status(status) = message.content {
            if status.execution_state == ExecutionState::Idle {
                return Ok(());
            }
        }
    }
}

pub(crate) async fn wait_for_comm_port(
    iopub: &mut runtimelib::ClientIoPubConnection,
    comm_id: &str,
    timeout: Duration,
) -> Result<u16> {
    debug!(comm_id = %comm_id, "Sidecar: waiting for comm port");
    let deadline = Instant::now() + timeout;
    loop {
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .unwrap_or(Duration::from_millis(0));
        if remaining.is_zero() {
            return Err(anyhow!("Timed out waiting for Ark LSP comm response"));
        }
        let message = match tokio::time::timeout(remaining, iopub.read()).await {
            Ok(Ok(message)) => message,
            Ok(Err(err)) => {
                if is_comm_close_missing_data(&err) {
                    debug!(error = ?err, "Ignoring comm_close without data");
                    continue;
                }
                return Err(err).context("Failed to read iopub message");
            }
            Err(_) => return Err(anyhow!("Timed out waiting for Ark LSP comm response")),
        };
        let JupyterMessage { content, .. } = message;
        debug!(
            message_type = %content.message_type(),
            "Sidecar: iopub message while waiting for port"
        );
        if let JupyterMessageContent::StreamContent(stream) = &content {
            debug!(stream_name = ?stream.name, stream_text = %stream.text, "Sidecar: iopub stream");
        }
        let JupyterMessageContent::CommMsg(comm_msg) = content else {
            if let JupyterMessageContent::CommClose(comm_close) = content {
                if comm_close.comm_id.0 == comm_id {
                    return Err(anyhow!("Comm closed before LSP port was received"));
                }
            }
            continue;
        };
        if comm_msg.comm_id.0 != comm_id {
            continue;
        }
        debug!(comm_msg_data = ?comm_msg.data, "Sidecar: comm_msg data");
        if let Some(port) = extract_comm_port(&comm_msg.data) {
            return Ok(port);
        }
    }
}

fn extract_comm_port(data: &Map<String, Value>) -> Option<u16> {
    if let Some(Value::Object(params)) = data.get("params") {
        if let Some(port) = find_port(&Value::Object(params.clone())) {
            return Some(port);
        }
    }
    if let Some(Value::Object(content)) = data.get("content") {
        if let Some(port) = find_port(&Value::Object(content.clone())) {
            return Some(port);
        }
    }
    find_port(&Value::Object(data.clone()))
}

fn find_port(value: &Value) -> Option<u16> {
    match value {
        Value::Object(map) => {
            if let Some(port) = parse_port_value(map.get("port")) {
                return Some(port);
            }
            for nested in map.values() {
                if let Some(port) = find_port(nested) {
                    return Some(port);
                }
            }
            None
        }
        Value::Array(values) => {
            for nested in values {
                if let Some(port) = find_port(nested) {
                    return Some(port);
                }
            }
            None
        }
        _ => None,
    }
}

fn parse_port_value(value: Option<&Value>) -> Option<u16> {
    match value? {
        Value::Number(num) => num.as_u64().and_then(|port| u16::try_from(port).ok()),
        Value::String(text) => text.parse::<u16>().ok(),
        _ => None,
    }
}

fn is_comm_close_missing_data<E: std::fmt::Debug>(err: &E) -> bool {
    let text = format!("{err:?}");
    text.contains("comm_close") && text.contains("missing field `data`")
}

#[cfg(test)]
mod tests {
    use super::parse_port_value;
    use serde_json::Value;

    #[test]
    fn parse_port_value_accepts_number() {
        let value = serde_json::json!(8787);
        assert_eq!(parse_port_value(Some(&value)), Some(8787));
    }

    #[test]
    fn parse_port_value_accepts_string() {
        let value = Value::String("9090".to_string());
        assert_eq!(parse_port_value(Some(&value)), Some(9090));
    }

    #[test]
    fn parse_port_value_rejects_invalid_type() {
        let value = Value::Bool(true);
        assert_eq!(parse_port_value(Some(&value)), None);
    }
}
