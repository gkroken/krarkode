// Front-end requests from the kernel (`rpc_request` on the Jupyter stdin channel),
// answered by the extension over a Unix socket.
//
// Ark implements rstudioapi calls that need an answer from the front end (save all
// files, ask for a password, the active editor's contents...) as a JSON-RPC request
// on the stdin channel, sent to the client whose execute_request is running, and R
// waits until it gets an `rpc_reply`. The console is that client, but only the
// extension can answer (it has the editor and VS Code's dialogs), so the console
// passes each request to the extension over the socket named by `--ui-rpc-socket`:
//
//   console -> extension: {"id": 1, "method": "ask_for_password", "params": {...}}\n
//   extension -> console: {"id": 1, "result": "..."}\n
//                     or: {"id": 1, "error": {"code": -32601, "message": "..."}}\n
//
// The reply's `result` or `error` becomes the rpc_reply's content as is. Without a
// socket, or when it fails, the request gets an error reply at once, so R never
// waits for an answer that can't come.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::sync::{mpsc, oneshot};
use tracing::{debug, warn};

/// JSON-RPC "method not found".
pub(crate) const METHOD_NOT_FOUND: i64 = -32601;
/// JSON-RPC "internal error".
pub(crate) const INTERNAL_ERROR: i64 = -32603;

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>;

/// A connection to the extension's request handler. Calls may be abandoned (an
/// interrupt): a late answer for an id nobody waits for is dropped.
pub(crate) struct UiRpcClient {
    next_id: AtomicU64,
    pending: Pending,
    writer_tx: mpsc::UnboundedSender<String>,
}

impl UiRpcClient {
    pub(crate) async fn connect(path: &str) -> Result<Self> {
        let stream = UnixStream::connect(path)
            .await
            .with_context(|| format!("Failed to connect to UI RPC socket {path}"))?;
        let (read_half, mut write_half) = stream.into_split();
        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));

        let (writer_tx, mut writer_rx) = mpsc::unbounded_channel::<String>();
        tokio::spawn(async move {
            while let Some(line) = writer_rx.recv().await {
                if let Err(err) = write_half.write_all(line.as_bytes()).await {
                    warn!(error = ?err, "UI RPC: write failed");
                    break;
                }
            }
        });

        let reader_pending = Arc::clone(&pending);
        tokio::spawn(async move {
            let mut lines = BufReader::new(read_half).lines();
            loop {
                match lines.next_line().await {
                    Ok(Some(line)) => dispatch_reply(&reader_pending, &line),
                    Ok(None) => {
                        debug!("UI RPC: socket closed by the extension");
                        break;
                    }
                    Err(err) => {
                        warn!(error = ?err, "UI RPC: read failed");
                        break;
                    }
                }
            }
            // Fail whatever is still waiting, rather than leaving it to wait forever.
            let waiting: Vec<_> = reader_pending.lock().unwrap().drain().collect();
            for (_, tx) in waiting {
                let _ = tx.send(rpc_error(INTERNAL_ERROR, "The extension closed the UI RPC connection"));
            }
        });

        Ok(Self {
            next_id: AtomicU64::new(1),
            pending,
            writer_tx,
        })
    }

    /// Sends one request; resolves to the rpc_reply content (`{"result": ...}` or
    /// `{"error": ...}`).
    pub(crate) fn call(&self, method: &str, params: Value) -> oneshot::Receiver<Value> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        let line = format!("{}\n", json!({ "id": id, "method": method, "params": params }));
        if self.writer_tx.send(line).is_err() {
            if let Some(tx) = self.pending.lock().unwrap().remove(&id) {
                let _ = tx.send(rpc_error(INTERNAL_ERROR, "The UI RPC connection is closed"));
            }
        }
        rx
    }
}

fn dispatch_reply(pending: &Pending, line: &str) {
    let Ok(reply) = serde_json::from_str::<Value>(line) else {
        warn!("UI RPC: ignored a reply that isn't JSON");
        return;
    };
    let Some(id) = reply.get("id").and_then(Value::as_u64) else {
        warn!("UI RPC: ignored a reply without an id");
        return;
    };
    let Some(tx) = pending.lock().unwrap().remove(&id) else {
        debug!(id, "UI RPC: dropped a reply nobody waits for (an interrupted request)");
        return;
    };
    let _ = tx.send(reply_content(&reply));
}

/// The rpc_reply content for the extension's reply: its `result` or `error`.
pub(crate) fn reply_content(reply: &Value) -> Value {
    if let Some(error) = reply.get("error") {
        let message = error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("The front end failed to answer");
        let code = error.get("code").and_then(Value::as_i64).unwrap_or(INTERNAL_ERROR);
        return rpc_error(code, message);
    }
    json!({ "result": reply.get("result").cloned().unwrap_or(Value::Null) })
}

/// A JSON-RPC error as rpc_reply content.
pub(crate) fn rpc_error(code: i64, message: &str) -> Value {
    json!({ "error": { "code": code, "message": message } })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn result_reply_becomes_result_content() {
        let content = reply_content(&json!({ "id": 3, "result": "secret" }));
        assert_eq!(content, json!({ "result": "secret" }));
    }

    #[test]
    fn missing_result_is_null() {
        let content = reply_content(&json!({ "id": 3 }));
        assert_eq!(content, json!({ "result": null }));
    }

    #[test]
    fn error_reply_keeps_code_and_message() {
        let content = reply_content(&json!({ "id": 3, "error": { "code": -32601, "message": "nope" } }));
        assert_eq!(content, json!({ "error": { "code": -32601, "message": "nope" } }));
    }

    #[test]
    fn late_reply_is_dropped() {
        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        dispatch_reply(&pending, r#"{"id": 9, "result": 1}"#);
        assert!(pending.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn round_trip_over_a_socket() {
        let dir = std::env::temp_dir().join(format!("ui-rpc-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("s.sock");
        let listener = tokio::net::UnixListener::bind(&path).unwrap();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (r, mut w) = stream.into_split();
            let mut lines = BufReader::new(r).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let req: Value = serde_json::from_str(&line).unwrap();
                let answer = json!({ "id": req["id"], "result": req["method"] });
                w.write_all(format!("{answer}\n").as_bytes()).await.unwrap();
            }
        });
        let client = UiRpcClient::connect(path.to_str().unwrap()).await.unwrap();
        let content = client.call("workspace_folder", Value::Null).await.unwrap();
        assert_eq!(content, json!({ "result": "workspace_folder" }));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
