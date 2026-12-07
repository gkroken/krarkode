// REPL mode: the console's kernel loop (kernel_loop.rs) driven over JSON lines on
// stdin/stdout instead of a terminal, for a front end of its own (the extension's
// Console view). Same execution, stdin-channel and completion handling as the
// terminal console; only the user interface differs.
//
// stdin, one JSON object per line:
//   {"type": "execute", "code": "..."}             run code (one at a time: wait for "done")
//   {"type": "input_reply", "value": "..."}        answer the pending "input_request"
//   {"type": "interrupt"}                          interrupt R
//   {"type": "complete", "id": 1, "code": "...", "cursor": 3}    cursor: UTF-8 byte offset
//   {"type": "is_complete", "id": 2, "code": "..."}
//   {"type": "exit"}                               stop this process (R keeps running)
// stdout, one JSON object per line:
//   {"type": "ready", "r_version": "R version 4.5.1 ..." | null, "version": "Python 3.12.3" | null,
//    "completion": true}                           (r_version from R; version from other kernels)
//   {"type": "output", "text": "..."}              output of the running code, with ANSI colours
//   {"type": "done"}                               the running code finished
//   {"type": "input_request", "prompt": "...", "password": false}
//   {"type": "input_cancelled"}                    the kernel no longer waits for that input
//   {"type": "completions", "id": 1, "items": [{"value", "description", "start", "end"}]}
//   {"type": "is_complete", "id": 2, "complete": true}
//   {"type": "disconnected", "message": "..."}     the kernel is gone; the process exits
// With --notebook, instead of "output" (and without completion):
//   {"type": "execution_count", "count": 3}        the running cell's number
//   {"type": "cell_output", "output": {"output_type": ..., ...}}   a Jupyter output as it is
//                                                  (output.rs notebook_event)
// Logs go to stderr.

use std::io::Write;
use std::sync::mpsc as std_mpsc;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result};
use reedline::{ValidationResult, Validator};
use runtimelib::{create_client_iopub_connection, ConnectionInfo};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, BufReader};
use tracing::{debug, info, warn};

use crate::connection::create_control_connection;
use crate::lsp_client::completion::completion_response_to_suggestions;
use crate::lsp_client::virtual_document::DebouncedVirtualDocument;

use super::kernel_loop::{run_kernel_loop, ConsoleRequest};
use super::output::ConsoleUiEvent;
use super::ui_rpc::UiRpcClient;
use super::validator::RValidator;
use super::kernel_query::{kernel_version, KernelCompleter};
use super::{init_lsp, query_r_version};

const COMPLETION_TIMEOUT: Duration = Duration::from_millis(1500);

/// A request from the front end (stdin).
#[derive(Debug, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(crate) enum ReplRequest {
    /// `location`: where the code came from in a file (`{"uri", "range"}`, lines from 0,
    /// characters in UTF-8 bytes), so Ark can put that file's breakpoints into it.
    Execute {
        code: String,
        #[serde(default)]
        location: Option<Value>,
    },
    InputReply { value: String },
    Interrupt,
    Complete { id: u64, code: String, cursor: usize },
    IsComplete { id: u64, code: String },
    Exit,
}

/// Writes one event line to stdout.
fn emit(event: &Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{event}");
    let _ = out.flush();
}

/// The stdout event for a kernel-loop event.
pub(crate) fn ui_event_json(event: &ConsoleUiEvent) -> Value {
    match event {
        ConsoleUiEvent::Output(text) => json!({ "type": "output", "text": text }),
        ConsoleUiEvent::ExecutionDone => json!({ "type": "done" }),
        ConsoleUiEvent::KernelDisconnected(message) => json!({ "type": "disconnected", "message": message }),
        ConsoleUiEvent::InputRequest { prompt, password } => {
            json!({ "type": "input_request", "prompt": prompt, "password": password })
        }
        ConsoleUiEvent::InputCancelled => json!({ "type": "input_cancelled" }),
        ConsoleUiEvent::PromptChanged { input, continuation } => {
            json!({ "type": "prompt", "input": input, "continuation": continuation })
        }
        ConsoleUiEvent::Notebook(event) => event.clone(),
    }
}

/// Whether R would take `code` as complete (or report a syntax error), rather than
/// wait for more lines: the terminal console's validator.
pub(crate) fn is_complete(code: &str) -> bool {
    matches!(RValidator.validate(code), ValidationResult::Complete)
}

pub(crate) async fn run_repl(
    connection_info: &ConnectionInfo,
    session_id: &str,
    ui_rpc_socket: Option<&str>,
    language: &str,
    notebook: bool,
) -> Result<()> {
    info!(mode = "repl", language, notebook, "Sidecar: starting REPL mode");
    let is_r = language == "r";
    super::output::set_r_errors(is_r);
    super::output::set_images_to_plots(!notebook);
    super::output::set_notebook(notebook);

    let ui_rpc = match ui_rpc_socket {
        Some(path) => match UiRpcClient::connect(path).await {
            Ok(client) => Some(client),
            Err(err) => {
                warn!(error = ?err, "REPL: no UI RPC connection; front-end requests get an error reply");
                None
            }
        },
        None => None,
    };

    let mut iopub = create_client_iopub_connection(connection_info, "", session_id)
        .await
        .context("Failed to connect iopub")?;
    // R: Ark's language server completes, and R reports its version. Other kernels:
    // the Jupyter protocol's complete_request and kernel_info.
    let (lsp_client, kernel_completer, r_version, version) = if notebook {
        // A notebook completes through VS Code's own language support, and its first
        // cell is [1]: R's version would be asked with an execution that counts, so
        // it isn't asked; kernel_info (the kernel's version, any kernel) doesn't count.
        let version = kernel_version(connection_info, session_id).await.ok();
        (None, None, None, version)
    } else if is_r {
        let lsp_client = match init_lsp(connection_info, session_id, &mut iopub).await {
            Ok(client) => Some(Arc::new(client)),
            Err(err) => {
                warn!(error = ?err, "REPL: no LSP client, completion disabled");
                None
            }
        };
        let r_version = query_r_version(connection_info, session_id, &mut iopub).await.ok();
        (lsp_client, None, r_version, None)
    } else {
        let completer = match KernelCompleter::connect(connection_info, session_id).await {
            Ok(completer) => Some(Arc::new(completer)),
            Err(err) => {
                warn!(error = ?err, "REPL: no completion shell, completion disabled");
                None
            }
        };
        let version = kernel_version(connection_info, session_id).await.ok();
        (None, completer, None, version)
    };
    let control = create_control_connection(connection_info, session_id)
        .await
        .context("Failed to connect control socket")?;

    let (interrupt_tx, interrupt_rx) = tokio::sync::mpsc::channel::<()>(4);
    let (request_tx, request_rx) = tokio::sync::mpsc::channel::<ConsoleRequest>(16);
    let (ui_event_tx, ui_event_rx) = std_mpsc::channel::<ConsoleUiEvent>();

    emit(&json!({
        "type": "ready",
        "r_version": r_version,
        "version": version,
        "completion": lsp_client.is_some() || kernel_completer.is_some(),
    }));

    // Kernel-loop events to stdout, from a thread of their own (the channel blocks).
    let forwarder = tokio::task::spawn_blocking(move || {
        for event in ui_event_rx {
            emit(&ui_event_json(&event));
            if matches!(event, ConsoleUiEvent::KernelDisconnected(_)) {
                break;
            }
        }
    });

    // Requests from stdin.
    let virtual_document = lsp_client.map(|client| DebouncedVirtualDocument::new(client, tokio::runtime::Handle::current()));
    let stdin_task = tokio::spawn(async move {
        let mut lines = BufReader::new(tokio::io::stdin()).lines();
        loop {
            let line = match lines.next_line().await {
                Ok(Some(line)) => line,
                Ok(None) | Err(_) => {
                    debug!("REPL: stdin closed, exiting");
                    let _ = request_tx.send(ConsoleRequest::Exit).await;
                    break;
                }
            };
            let request = match serde_json::from_str::<ReplRequest>(&line) {
                Ok(request) => request,
                Err(err) => {
                    warn!(error = %err, "REPL: ignored a request that doesn't parse");
                    continue;
                }
            };
            match request {
                ReplRequest::Execute { code, location } => {
                    let _ = request_tx.send(ConsoleRequest::Execute(code, location)).await;
                }
                ReplRequest::InputReply { value } => {
                    let _ = request_tx.send(ConsoleRequest::InputReply(value)).await;
                }
                ReplRequest::Interrupt => {
                    let _ = interrupt_tx.send(()).await;
                }
                ReplRequest::IsComplete { id, code } => {
                    emit(&json!({ "type": "is_complete", "id": id, "complete": is_complete(&code) }));
                }
                ReplRequest::Complete { id, code, cursor } if kernel_completer.is_some() => {
                    let completer = kernel_completer.clone().unwrap();
                    tokio::spawn(async move {
                        let items = match completer.complete(&code, cursor, COMPLETION_TIMEOUT).await {
                            Ok(items) => items
                                .into_iter()
                                .map(|c| json!({ "value": c.value, "description": null, "start": c.start, "end": c.end }))
                                .collect::<Vec<_>>(),
                            Err(err) => {
                                debug!(error = %err, "REPL: kernel completion failed");
                                vec![]
                            }
                        };
                        emit(&json!({ "type": "completions", "id": id, "items": items }));
                    });
                }
                ReplRequest::Complete { id, code, cursor } => {
                    let document = virtual_document.clone();
                    tokio::spawn(async move {
                        let items = match document {
                            Some(document) if cursor <= code.len() && code.is_char_boundary(cursor) => {
                                match tokio::time::timeout(COMPLETION_TIMEOUT, document.complete(&code, cursor)).await {
                                    Ok(Ok(response)) => completion_response_to_suggestions(response, &code, cursor)
                                        .into_iter()
                                        .map(|s| json!({
                                            "value": s.value,
                                            "description": s.description,
                                            "start": s.span.start,
                                            "end": s.span.end,
                                        }))
                                        .collect::<Vec<_>>(),
                                    _ => vec![],
                                }
                            }
                            _ => vec![],
                        };
                        emit(&json!({ "type": "completions", "id": id, "items": items }));
                    });
                }
                ReplRequest::Exit => {
                    let _ = request_tx.send(ConsoleRequest::Exit).await;
                    break;
                }
            }
        }
    });

    let result = run_kernel_loop(
        connection_info,
        session_id,
        iopub,
        request_rx,
        ui_event_tx,
        control,
        interrupt_rx,
        ui_rpc,
    )
    .await;

    stdin_task.abort();
    let _ = forwarder.await;
    debug!("REPL mode: finished");
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_parse() {
        assert_eq!(
            serde_json::from_str::<ReplRequest>(r#"{"type":"execute","code":"1+1"}"#).unwrap(),
            ReplRequest::Execute { code: "1+1".into(), location: None }
        );
        let location = json!({ "uri": "file:///w/a.R", "range": { "start": { "line": 2, "character": 0 }, "end": { "line": 4, "character": 1 } } });
        assert_eq!(
            serde_json::from_str::<ReplRequest>(&json!({ "type": "execute", "code": "f()", "location": location }).to_string()).unwrap(),
            ReplRequest::Execute { code: "f()".into(), location: Some(location.clone()) }
        );
        // Ark reads it from the execute_request's `positron.code_location`.
        let request = serde_json::to_value(super::super::kernel_loop::console_execute_request("f()".into(), Some(location.clone()))).unwrap();
        assert_eq!(request["positron"]["code_location"], location);
        assert_eq!(request["allow_stdin"], json!(true));
        let plain = serde_json::to_value(super::super::kernel_loop::console_execute_request("1".into(), None)).unwrap();
        assert!(plain.get("positron").is_none(), "no positron field without a location: {plain}");
        assert_eq!(
            serde_json::from_str::<ReplRequest>(r#"{"type":"complete","id":4,"code":"pri","cursor":3}"#).unwrap(),
            ReplRequest::Complete { id: 4, code: "pri".into(), cursor: 3 }
        );
        assert_eq!(serde_json::from_str::<ReplRequest>(r#"{"type":"interrupt"}"#).unwrap(), ReplRequest::Interrupt);
        assert!(serde_json::from_str::<ReplRequest>(r#"{"type":"nope"}"#).is_err());
    }

    #[test]
    fn events_serialize() {
        assert_eq!(
            ui_event_json(&ConsoleUiEvent::InputRequest { prompt: "Pw: ".into(), password: true }),
            json!({ "type": "input_request", "prompt": "Pw: ", "password": true })
        );
        assert_eq!(ui_event_json(&ConsoleUiEvent::ExecutionDone), json!({ "type": "done" }));
    }

    #[test]
    fn completeness() {
        assert!(is_complete("1 + 1"));
        assert!(!is_complete("f <- function(x) {"));
        assert!(!is_complete("c(1,"));
        assert!(is_complete(""));
    }
}
