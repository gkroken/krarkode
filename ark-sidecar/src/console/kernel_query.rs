// Questions the console asks a kernel that isn't Ark (a Python kernel, ipykernel),
// through the plain Jupyter protocol: its language and version (kernel_info), and
// completions (complete_request). Ark answers these through R and its own language
// server instead (query_r_version, init_lsp).

use std::time::Duration;

use anyhow::{bail, Context, Result};
use runtimelib::{
    ClientShellConnection, CompleteRequest, ConnectionInfo, JupyterMessage, JupyterMessageContent,
    KernelInfoRequest,
};
use tokio::sync::Mutex;

use crate::connection::create_shell_connection;

const REPLY_TIMEOUT: Duration = Duration::from_secs(10);

/// Waits on `shell` for the reply to `msg_id`, skipping others (late replies).
async fn reply_to(shell: &mut ClientShellConnection, msg_id: &str, timeout: Duration) -> Result<JupyterMessage> {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            bail!("No reply from the kernel in time");
        }
        let message = tokio::time::timeout(remaining, shell.read())
            .await
            .context("No reply from the kernel in time")??;
        if message.parent_header.as_ref().is_some_and(|h| h.msg_id == msg_id) {
            return Ok(message);
        }
    }
}

/// "Python 3.12.3": the kernel's language and version, from kernel_info.
pub(crate) async fn kernel_version(connection_info: &ConnectionInfo, session_id: &str) -> Result<String> {
    let mut shell = create_shell_connection(connection_info, session_id)
        .await
        .context("Failed to connect shell for kernel_info")?;
    let message = JupyterMessage::new(KernelInfoRequest {}, None);
    let msg_id = message.header.msg_id.clone();
    shell.send(message).await.context("Failed to send kernel_info_request")?;
    match reply_to(&mut shell, &msg_id, REPLY_TIMEOUT).await?.content {
        JupyterMessageContent::KernelInfoReply(reply) => {
            Ok(format_version(&reply.language_info.name, &reply.language_info.version))
        }
        other => bail!("Unexpected reply to kernel_info_request: {}", other.message_type()),
    }
}

pub(crate) fn format_version(name: &str, version: &str) -> String {
    let mut chars = name.chars();
    let name = match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect::<String>(),
        None => String::new(),
    };
    format!("{name} {version}").trim().to_string()
}

/// One completion: the text, and the UTF-8 byte range of the code it replaces.
#[derive(Debug, PartialEq)]
pub(crate) struct Completion {
    pub value: String,
    pub start: usize,
    pub end: usize,
}

/// Completions from the kernel's complete_request, over a shell socket of its own (the
/// kernel loop's is busy with executions; a busy kernel answers once it is idle, so
/// callers time out).
pub(crate) struct KernelCompleter {
    shell: Mutex<ClientShellConnection>,
}

impl KernelCompleter {
    pub(crate) async fn connect(connection_info: &ConnectionInfo, session_id: &str) -> Result<Self> {
        let shell = create_shell_connection(connection_info, session_id)
            .await
            .context("Failed to connect shell for completion")?;
        Ok(Self { shell: Mutex::new(shell) })
    }

    /// `cursor` is a UTF-8 byte offset into `code`, as the front end sends it.
    pub(crate) async fn complete(&self, code: &str, cursor: usize, timeout: Duration) -> Result<Vec<Completion>> {
        if cursor > code.len() || !code.is_char_boundary(cursor) {
            bail!("Cursor is not on a character boundary");
        }
        let mut shell = self.shell.lock().await;
        // Jupyter counts positions in code points.
        let request = CompleteRequest { code: code.to_string(), cursor_pos: code[..cursor].chars().count() };
        let message = JupyterMessage::new(request, None);
        let msg_id = message.header.msg_id.clone();
        shell.send(message).await.context("Failed to send complete_request")?;
        match reply_to(&mut shell, &msg_id, timeout).await?.content {
            JupyterMessageContent::CompleteReply(reply) => {
                let start = char_to_byte(code, reply.cursor_start);
                let end = char_to_byte(code, reply.cursor_end);
                Ok(reply
                    .matches
                    .into_iter()
                    .map(|value| Completion { value, start, end })
                    .collect())
            }
            other => bail!("Unexpected reply to complete_request: {}", other.message_type()),
        }
    }
}

/// The byte offset of code point `index` (the end of `code` if past it).
pub(crate) fn char_to_byte(code: &str, index: usize) -> usize {
    code.char_indices().nth(index).map(|(byte, _)| byte).unwrap_or(code.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_names_the_language() {
        assert_eq!(format_version("python", "3.12.3"), "Python 3.12.3");
        assert_eq!(format_version("", "1"), "1");
    }

    #[test]
    fn code_points_to_bytes() {
        assert_eq!(char_to_byte("æble.up", 0), 0);
        assert_eq!(char_to_byte("æble.up", 5), 6);
        assert_eq!(char_to_byte("abc", 9), 3);
    }
}
