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
//   console -> extension: {"cancel": 1}\n   (the kernel no longer waits: an interrupt;
//                                           the extension closes the request's box)
//
// The reply's `result` or `error` becomes the rpc_reply's content as is. When the
// extension's side has gone (a reload restarts the extension host; this console's
// terminal survives), the next request reconnects to the socket the newest
// extension host names in CURRENT_FILE. Without a socket to reach, the request gets
// an error reply at once, so R never waits for an answer that can't come.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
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

/// The file, next to the sockets, in which the newest extension host names its
/// socket (uiRpcServer.ts). A console that outlives its window (a browser reload
/// restarts the extension host, but the console's terminal survives) reconnects
/// to the socket named there.
pub(crate) const CURRENT_FILE: &str = "current";

/// One connection. `closed` is set once the extension's side goes away (read EOF
/// or a failed write); a closed connection is never used again.
struct Conn {
    writer_tx: mpsc::UnboundedSender<String>,
    pending: Pending,
    closed: Arc<AtomicBool>,
}

fn fail_all(pending: &Pending, message: &str) {
    let waiting: Vec<_> = pending.lock().unwrap().drain().collect();
    for (_, tx) in waiting {
        let _ = tx.send(rpc_error(INTERNAL_ERROR, message));
    }
}

impl Conn {
    async fn open(path: &str) -> Result<Self> {
        let stream = UnixStream::connect(path)
            .await
            .with_context(|| format!("Failed to connect to UI RPC socket {path}"))?;
        let (read_half, mut write_half) = stream.into_split();
        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let closed = Arc::new(AtomicBool::new(false));

        let (writer_tx, mut writer_rx) = mpsc::unbounded_channel::<String>();
        let writer_pending = Arc::clone(&pending);
        let writer_closed = Arc::clone(&closed);
        tokio::spawn(async move {
            while let Some(line) = writer_rx.recv().await {
                if let Err(err) = write_half.write_all(line.as_bytes()).await {
                    warn!(error = ?err, "UI RPC: write failed");
                    writer_closed.store(true, Ordering::SeqCst);
                    fail_all(&writer_pending, "The UI RPC connection is closed");
                    break;
                }
            }
        });

        let reader_pending = Arc::clone(&pending);
        let reader_closed = Arc::clone(&closed);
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
            // Closed before failing what waits, so no later call can slip in unanswered.
            reader_closed.store(true, Ordering::SeqCst);
            fail_all(&reader_pending, "The extension closed the UI RPC connection");
        });

        Ok(Self { writer_tx, pending, closed })
    }

    fn is_open(&self) -> bool {
        !self.closed.load(Ordering::SeqCst)
    }
}

/// A connection to the extension's request handler, reconnecting when the
/// extension host it was talking to has gone. Calls may be abandoned (an
/// interrupt): a late answer for an id nobody waits for is dropped.
pub(crate) struct UiRpcClient {
    path: String,
    next_id: Arc<AtomicU64>,
    conn: Arc<tokio::sync::Mutex<Option<Conn>>>,
}

impl UiRpcClient {
    pub(crate) async fn connect(path: &str) -> Result<Self> {
        let conn = Conn::open(path).await?;
        Ok(Self {
            path: path.to_string(),
            next_id: Arc::new(AtomicU64::new(1)),
            conn: Arc::new(tokio::sync::Mutex::new(Some(conn))),
        })
    }

    /// Sends one request; resolves to the rpc_reply content (`{"result": ...}` or
    /// `{"error": ...}`). Always resolves: with an error at once if no extension
    /// can be reached.
    pub(crate) fn call(&self, method: &str, params: Value) -> oneshot::Receiver<Value> {
        self.call_with_id(method, params).1
    }

    /// call(), with the request's id, for cancel().
    pub(crate) fn call_with_id(&self, method: &str, params: Value) -> (u64, oneshot::Receiver<Value>) {
        let (tx, rx) = oneshot::channel();
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let line = format!("{}\n", json!({ "id": id, "method": method, "params": params }));
        let conn = Arc::clone(&self.conn);
        let path = self.path.clone();
        tokio::spawn(async move {
            let mut guard = conn.lock().await;
            if !guard.as_ref().is_some_and(Conn::is_open) {
                *guard = reconnect(&path).await;
            }
            let Some(conn) = guard.as_ref() else {
                let _ = tx.send(rpc_error(INTERNAL_ERROR, "No VS Code window is connected to answer this request"));
                return;
            };
            conn.pending.lock().unwrap().insert(id, tx);
            // Checked again with the entry in place: the reader may have closed meanwhile.
            if !conn.is_open() || conn.writer_tx.send(line).is_err() {
                if let Some(tx) = conn.pending.lock().unwrap().remove(&id) {
                    let _ = tx.send(rpc_error(INTERNAL_ERROR, "The UI RPC connection is closed"));
                }
            }
        });
        (id, rx)
    }

    /// The kernel no longer waits for request `id` (an interrupt): tells the extension,
    /// which closes the box it opened for it. Its late answer, if any, is dropped.
    pub(crate) fn cancel(&self, id: u64) {
        let conn = Arc::clone(&self.conn);
        tokio::spawn(async move {
            let guard = conn.lock().await;
            if let Some(conn) = guard.as_ref().filter(|c| c.is_open()) {
                conn.pending.lock().unwrap().remove(&id);
                let _ = conn.writer_tx.send(format!("{}\n", json!({ "cancel": id })));
            }
        });
    }
}

/// The socket the newest extension host names in CURRENT_FILE, else the one this
/// console was started with.
async fn reconnect(path: &str) -> Option<Conn> {
    let mut candidates = Vec::new();
    if let Some(dir) = std::path::Path::new(path).parent() {
        if let Ok(named) = std::fs::read_to_string(dir.join(CURRENT_FILE)) {
            let named = named.trim().to_string();
            // Only a socket in the same private directory.
            if std::path::Path::new(&named).parent() == Some(dir) {
                candidates.push(named);
            }
        }
    }
    candidates.push(path.to_string());
    candidates.dedup();
    for candidate in candidates {
        match Conn::open(&candidate).await {
            Ok(conn) => {
                debug!(socket = %candidate, "UI RPC: reconnected");
                return Some(conn);
            }
            Err(err) => debug!(error = ?err, "UI RPC: reconnect failed"),
        }
    }
    None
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

    #[tokio::test]
    async fn cancel_tells_the_extension_and_drops_the_late_answer() {
        let dir = std::env::temp_dir().join(format!("ui-rpc-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("s.sock");
        let listener = tokio::net::UnixListener::bind(&path).unwrap();
        let (seen_tx, mut seen_rx) = mpsc::unbounded_channel::<Value>();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (r, mut w) = stream.into_split();
            let mut lines = BufReader::new(r).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let msg: Value = serde_json::from_str(&line).unwrap();
                let _ = seen_tx.send(msg.clone());
                if let Some(id) = msg.get("cancel") {
                    // Answers anyway, late: the console must drop it.
                    w.write_all(format!("{}\n", json!({ "id": id, "result": "late" })).as_bytes()).await.unwrap();
                }
            }
        });
        let client = UiRpcClient::connect(path.to_str().unwrap()).await.unwrap();
        let (id, mut answer) = client.call_with_id("ask_for_password", json!({ "prompt": "Pw" }));
        assert_eq!(seen_rx.recv().await.unwrap()["method"], "ask_for_password");
        client.cancel(id);
        assert_eq!(seen_rx.recv().await.unwrap(), json!({ "cancel": id }));
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        // Nobody answers it: the sender was dropped with the pending entry.
        assert!(answer.try_recv().is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Answers each request with `tag` until the connection or the task ends.
    fn serve(listener: tokio::net::UnixListener, tag: &'static str, once: bool) {
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else { return };
                if once {
                    drop(stream); // the extension going away
                    return;
                }
                tokio::spawn(async move {
                    let (r, mut w) = stream.into_split();
                    let mut lines = BufReader::new(r).lines();
                    while let Ok(Some(line)) = lines.next_line().await {
                        let req: Value = serde_json::from_str(&line).unwrap();
                        let answer = json!({ "id": req["id"], "result": tag });
                        w.write_all(format!("{answer}\n").as_bytes()).await.unwrap();
                    }
                });
            }
        });
    }

    fn temp_dir() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("ui-rpc-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// krarkode-93d6aca-F1: after the extension closes the socket, a call is answered
    /// at once (with an error), not left waiting.
    #[tokio::test]
    async fn call_after_the_extension_closed_the_socket_fails_at_once() {
        let dir = temp_dir();
        let path = dir.join("old.sock");
        serve(tokio::net::UnixListener::bind(&path).unwrap(), "old", true);
        let client = UiRpcClient::connect(path.to_str().unwrap()).await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        std::fs::remove_file(&path).unwrap(); // the server unlinks it on dispose
        let content = tokio::time::timeout(std::time::Duration::from_secs(5), client.call("workspace_folder", Value::Null))
            .await
            .expect("answered at once")
            .unwrap();
        assert_eq!(content["error"]["code"], json!(INTERNAL_ERROR));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// After a reload, the console reaches the new extension host named in CURRENT_FILE.
    #[tokio::test]
    async fn reconnects_to_the_socket_named_in_current() {
        let dir = temp_dir();
        let old = dir.join("old.sock");
        serve(tokio::net::UnixListener::bind(&old).unwrap(), "old", true);
        let client = UiRpcClient::connect(old.to_str().unwrap()).await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        std::fs::remove_file(&old).unwrap();
        let new = dir.join("new.sock");
        serve(tokio::net::UnixListener::bind(&new).unwrap(), "new", false);
        std::fs::write(dir.join(CURRENT_FILE), new.to_str().unwrap()).unwrap();
        let content = client.call("workspace_folder", Value::Null).await.unwrap();
        assert_eq!(content, json!({ "result": "new" }));
        // and stays on it
        let content = client.call("workspace_folder", Value::Null).await.unwrap();
        assert_eq!(content, json!({ "result": "new" }));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A CURRENT_FILE naming a socket outside the private directory is ignored.
    #[tokio::test]
    async fn current_outside_the_directory_is_ignored() {
        let dir = temp_dir();
        let other = temp_dir();
        let path = dir.join("s.sock");
        let elsewhere = other.join("x.sock");
        serve(tokio::net::UnixListener::bind(&elsewhere).unwrap(), "elsewhere", false);
        std::fs::write(dir.join(CURRENT_FILE), elsewhere.to_str().unwrap()).unwrap();
        assert!(reconnect(path.to_str().unwrap()).await.is_none());
        std::fs::remove_dir_all(&dir).unwrap();
        std::fs::remove_dir_all(&other).unwrap();
    }
}
