// Kernel output formatting for console mode.
//
// Formats Jupyter iopub messages for terminal display using ANSI colors.

use std::sync::atomic::{AtomicBool, Ordering};
use nu_ansi_term::{Color, Style};
use runtimelib::{media::MediaType, JupyterMessageContent};
use tracing::debug;

/// UI event sent from kernel_loop to reedline_loop.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ConsoleUiEvent {
    /// A line of formatted output to print to stdout.
    Output(String),
    /// Execution is complete (kernel returned to idle).
    ExecutionDone,
    /// The kernel is no longer reachable and the console should exit.
    KernelDisconnected(String),
    /// The kernel asks for a line of input (`readline()`, `menu()`, a password
    /// prompt); the answer goes back as `ConsoleRequest::InputReply`.
    InputRequest { prompt: String, password: bool },
    /// The kernel no longer waits for that input (interrupted, or done).
    InputCancelled,
    /// The kernel's prompt changed: Ark's `prompt_state` (on the UI comm), e.g.
    /// "Browse[1]> " inside `browser()`, "> " again after it.
    PromptChanged { input: String, continuation: String },
    /// Notebook mode: an event for the notebook as it is (see `notebook_event`).
    Notebook(serde_json::Value),
}

static NOTEBOOK: AtomicBool = AtomicBool::new(false);

/// Notebook mode: outputs go out as Jupyter outputs (`notebook_event`), not as text.
pub(crate) fn set_notebook(on: bool) {
    NOTEBOOK.store(on, Ordering::Relaxed);
}

pub(crate) fn notebook_mode() -> bool {
    NOTEBOOK.load(Ordering::Relaxed)
}

/// An iopub message of the running cell as a notebook event: its output in nbformat's
/// shape ({"type": "cell_output", "output": {"output_type": "stream" | "display_data" |
/// "update_display_data" | "execute_result" | "error" | "clear_output", ...}}), with a
/// display's id at the top ("display_id") for update_display_data; or the cell's
/// execution count ({"type": "execution_count", "count": 3}).
pub(crate) fn notebook_event(content: &JupyterMessageContent) -> Option<serde_json::Value> {
    use serde_json::json;
    let display_id = |transient: Option<&runtimelib::Transient>| {
        transient.and_then(|t| t.display_id.clone())
    };
    let output = match content {
        JupyterMessageContent::ExecuteInput(input) => {
            return Some(json!({ "type": "execution_count", "count": input.execution_count }));
        }
        JupyterMessageContent::StreamContent(stream) => json!({
            "output_type": "stream",
            "name": match stream.name { runtimelib::Stdio::Stderr => "stderr", runtimelib::Stdio::Stdout => "stdout" },
            "text": stream.text,
        }),
        JupyterMessageContent::DisplayData(display) => json!({
            "output_type": "display_data",
            "data": display.data,
            "metadata": display.metadata,
            "display_id": display_id(display.transient.as_ref()),
        }),
        JupyterMessageContent::UpdateDisplayData(update) => json!({
            "output_type": "update_display_data",
            "data": update.data,
            "metadata": update.metadata,
            "display_id": update.transient.display_id,
        }),
        JupyterMessageContent::ExecuteResult(result) => json!({
            "output_type": "execute_result",
            "execution_count": result.execution_count,
            "data": result.data,
            "metadata": result.metadata,
            "display_id": display_id(result.transient.as_ref()),
        }),
        JupyterMessageContent::ErrorOutput(error) => json!({
            "output_type": "error",
            "ename": error.ename,
            "evalue": error.evalue,
            "traceback": error.traceback,
        }),
        JupyterMessageContent::ClearOutput(clear) => json!({ "output_type": "clear_output", "wait": clear.wait }),
        _ => return None,
    };
    Some(json!({ "type": "cell_output", "output": output }))
}

/// The prompts in an iopub comm message, if it is Ark's `prompt_state` event. Every
/// client sees it (iopub is broadcast), whichever client opened the UI comm.
pub(crate) fn prompt_state(content: &JupyterMessageContent) -> Option<(String, String)> {
    let JupyterMessageContent::CommMsg(msg) = content else {
        return None;
    };
    if msg.data.get("method").and_then(|m| m.as_str()) != Some("prompt_state") {
        return None;
    }
    let params = msg.data.get("params")?;
    let text = |key: &str| params.get(key).and_then(|v| v.as_str()).map(str::to_string);
    Some((text("input_prompt")?, text("continuation_prompt").unwrap_or_else(|| "+ ".to_string())))
}

const DISCONNECT_MESSAGE: &str = "Lost connection to the Ark kernel. Closing console.\n\
     The R session may still be running. Reconnect with:\n  \
     vscode-r-ark-sidecar console --connection-file <path>\n";

pub(crate) fn kernel_disconnect_message() -> String {
    DISCONNECT_MESSAGE.to_string()
}

/// Format an iopub message content for terminal display.
///
/// Returns `Some(formatted_string)` for displayable messages,
/// `None` for messages that should be silently ignored.
pub(crate) fn format_iopub_content(content: &JupyterMessageContent) -> Option<String> {
    match content {
        JupyterMessageContent::StreamContent(stream) => {
            debug!(stream_name = ?stream.name, "Console: stream output");
            match stream.name {
                runtimelib::Stdio::Stderr => Some(Color::Red.paint(&stream.text).to_string()),
                runtimelib::Stdio::Stdout => Some(stream.text.clone()),
            }
        }
        JupyterMessageContent::ExecuteResult(result) => {
            debug!("Console: execute_result");
            extract_text_plain(&result.data.content)
        }
        JupyterMessageContent::DisplayData(display) => {
            debug!("Console: display_data");
            if IMAGES_TO_PLOTS.load(Ordering::Relaxed) && has_png(&display.data.content) {
                return None;
            }
            let text = extract_text_plain(&display.data.content);
            if text.is_some() {
                return text;
            }
            // If no text/plain, check for images
            if has_image(&display.data.content) {
                Some(
                    Style::new()
                        .dimmed()
                        .paint("[Image output not displayable in terminal]")
                        .to_string()
                        + "\n",
                )
            } else {
                None
            }
        }
        JupyterMessageContent::ErrorOutput(error) => {
            debug!(ename = %error.ename, "Console: error output");
            Some(format_error(error))
        }
        _ => None,
    }
}

/// What an execute_reply asks to show in a pager (IPython's `len?`, `obj??`, `%magic?`):
/// its text, for the console to print. Without this the help text was dropped.
pub(crate) fn page_text(reply: &runtimelib::ExecuteReply) -> Option<String> {
    let pages: Vec<String> = reply
        .payload
        .iter()
        .filter_map(|payload| match payload {
            runtimelib::Payload::Page { data, .. } => extract_text_plain(&data.content),
            _ => None,
        })
        .collect();
    (!pages.is_empty()).then(|| pages.concat())
}

/// Extract text/plain from media content.
fn extract_text_plain(content: &[MediaType]) -> Option<String> {
    for media in content {
        if let MediaType::Plain(text) = media {
            let mut result = text.clone();
            if !result.ends_with('\n') {
                result.push('\n');
            }
            return Some(result);
        }
    }
    None
}

/// Check if media content contains an image type.
fn has_image(content: &[MediaType]) -> bool {
    content.iter().any(|m| {
        matches!(
            m,
            MediaType::Png(_) | MediaType::Jpeg(_) | MediaType::Gif(_) | MediaType::Svg(_)
        )
    })
}

/// Whether errors come from R (Ark): false for other kernels, whose traceback is the
/// whole message (Python's ends with "ZeroDivisionError: division by zero").
static R_ERRORS: AtomicBool = AtomicBool::new(true);

pub(crate) fn set_r_errors(r: bool) {
    R_ERRORS.store(r, Ordering::Relaxed);
}

/// Whether images go to the Plots view (the Console panel), so the console prints
/// nothing for them: not even their text/plain ("<Figure size 640x480 with 1 Axes>").
static IMAGES_TO_PLOTS: AtomicBool = AtomicBool::new(false);

pub(crate) fn set_images_to_plots(on: bool) {
    IMAGES_TO_PLOTS.store(on, Ordering::Relaxed);
}

fn has_png(content: &[MediaType]) -> bool {
    content.iter().any(|m| matches!(m, MediaType::Png(_)))
}

/// Format an error output with ANSI colors.
fn format_error(error: &runtimelib::ErrorOutput) -> String {
    if !R_ERRORS.load(Ordering::Relaxed) {
        return format_kernel_traceback(error);
    }
    let mut output = String::new();

    // Error header. Ark leaves ename empty and puts R's whole message, starting
    // "Error:", in evalue: print that as R would, not as "Error in : Error: ...".
    let header = if error.ename.is_empty() {
        format!("{}\n", error.evalue.trim_end())
    } else {
        format!("Error in {}: {}\n", error.ename, error.evalue)
    };
    output.push_str(&Color::Red.bold().paint(header).to_string());

    // Traceback lines
    for line in &error.traceback {
        output.push_str(&Color::Red.paint(line).to_string());
        if !line.ends_with('\n') {
            output.push('\n');
        }
    }

    output
}

/// Another kernel's error: its traceback as it colours it, else "ename: evalue".
fn format_kernel_traceback(error: &runtimelib::ErrorOutput) -> String {
    if error.traceback.is_empty() {
        let line = format!("{}: {}\n", error.ename, error.evalue);
        return Color::Red.paint(line).to_string();
    }
    let mut output = String::new();
    for line in &error.traceback {
        output.push_str(line);
        if !line.ends_with('\n') {
            output.push('\n');
        }
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;
    use runtimelib::{ExecuteResult, ExecutionCount, StreamContent};

    #[test]
    fn notebook_events_keep_jupyter_outputs_as_they_are() {
        use serde_json::json;
        let media: runtimelib::media::Media =
            serde_json::from_value(json!({ "image/png": "iVBORw0KGgo=", "text/plain": "<Figure>" })).unwrap();
        let mut display = runtimelib::DisplayData::new(media.clone());
        display.transient = Some(runtimelib::Transient { display_id: Some("d1".into()) });
        let event = notebook_event(&JupyterMessageContent::DisplayData(display)).unwrap();
        assert_eq!(event["type"], "cell_output");
        assert_eq!(event["output"]["output_type"], "display_data");
        assert_eq!(event["output"]["data"]["image/png"], "iVBORw0KGgo=");
        assert_eq!(event["output"]["data"]["text/plain"], "<Figure>");
        assert_eq!(event["output"]["display_id"], "d1");

        let stream = runtimelib::StreamContent { name: runtimelib::Stdio::Stderr, text: "warn\n".into() };
        assert_eq!(
            notebook_event(&JupyterMessageContent::StreamContent(stream)).unwrap(),
            json!({ "type": "cell_output", "output": { "output_type": "stream", "name": "stderr", "text": "warn\n" } })
        );
        let error = runtimelib::ErrorOutput { ename: "ValueError".into(), evalue: "bad".into(), traceback: vec!["tb".into()] };
        assert_eq!(notebook_event(&JupyterMessageContent::ErrorOutput(error)).unwrap()["output"]["traceback"], json!(["tb"]));
        assert_eq!(
            notebook_event(&JupyterMessageContent::ClearOutput(runtimelib::ClearOutput { wait: true })).unwrap()["output"],
            json!({ "output_type": "clear_output", "wait": true })
        );
        let status = runtimelib::Status { execution_state: runtimelib::ExecutionState::Idle };
        assert!(notebook_event(&JupyterMessageContent::Status(status)).is_none());
    }


    fn comm_msg(data: serde_json::Value) -> JupyterMessageContent {
        JupyterMessageContent::CommMsg(runtimelib::CommMsg {
            comm_id: runtimelib::CommId("ui".to_string()),
            data: data.as_object().cloned().unwrap_or_default(),
        })
    }

    #[test]
    fn page_text_reads_the_pager_payload() {
        let mut reply = runtimelib::ExecuteReply::default();
        assert_eq!(page_text(&reply), None);
        reply.payload = vec![
            runtimelib::Payload::Page {
                data: vec![MediaType::Plain("Signature: len(obj, /)".to_string())].into(),
                start: 0,
            },
            runtimelib::Payload::SetNextInput { text: "x".to_string(), replace: false },
        ];
        assert_eq!(page_text(&reply), Some("Signature: len(obj, /)\n".to_string()));
    }

    #[test]
    fn prompt_state_reads_arks_event() {
        let browse = comm_msg(serde_json::json!({
            "method": "prompt_state",
            "params": {"input_prompt": "Browse[1]> ", "continuation_prompt": "+ "}
        }));
        assert_eq!(prompt_state(&browse), Some(("Browse[1]> ".to_string(), "+ ".to_string())));
        let busy = comm_msg(serde_json::json!({"method": "busy", "params": {"busy": true}}));
        assert_eq!(prompt_state(&busy), None);
        let no_params = comm_msg(serde_json::json!({"method": "prompt_state"}));
        assert_eq!(prompt_state(&no_params), None);
    }

    #[test]
    fn format_stdout_stream() {
        let content = JupyterMessageContent::StreamContent(StreamContent::stdout("hello\n"));
        let result = format_iopub_content(&content);
        assert_eq!(result, Some("hello\n".to_string()));
    }

    #[test]
    fn format_execute_result_text_plain() {
        let result = ExecuteResult::new(
            ExecutionCount::new(1),
            vec![MediaType::Plain("[1] 42".to_string())].into(),
        );
        let content = JupyterMessageContent::ExecuteResult(result);
        let formatted = format_iopub_content(&content);
        assert_eq!(formatted, Some("[1] 42\n".to_string()));
    }

    #[test]
    fn images_for_the_plots_view_print_nothing() {
        let display = runtimelib::DisplayData::new(
            vec![MediaType::Plain("<Figure size 640x480 with 1 Axes>".to_string()), MediaType::Png("iVBOR".to_string())].into(),
        );
        let content = JupyterMessageContent::DisplayData(display);
        set_images_to_plots(true);
        assert_eq!(format_iopub_content(&content), None);
        set_images_to_plots(false);
        assert!(format_iopub_content(&content).unwrap().contains("Figure"));
    }

    #[test]
    fn other_kernels_print_their_traceback_as_is() {
        let error = runtimelib::ErrorOutput {
            ename: "ZeroDivisionError".to_string(),
            evalue: "division by zero".to_string(),
            traceback: vec!["Traceback (most recent call last):".to_string(), "ZeroDivisionError: division by zero".to_string()],
        };
        assert_eq!(
            format_kernel_traceback(&error),
            "Traceback (most recent call last):\nZeroDivisionError: division by zero\n"
        );
        let bare = runtimelib::ErrorOutput { ename: "E".to_string(), evalue: "v".to_string(), traceback: vec![] };
        assert!(format_kernel_traceback(&bare).contains("E: v"));
    }

    #[test]
    fn format_error_output() {
        let error = runtimelib::ErrorOutput {
            ename: "simpleError".to_string(),
            evalue: "oops".to_string(),
            traceback: vec!["line 1".to_string(), "line 2".to_string()],
        };
        let content = JupyterMessageContent::ErrorOutput(error);
        let result = format_iopub_content(&content);
        assert!(result.is_some());
        // Contains the error text (with ANSI codes)
        let text = result.unwrap();
        assert!(text.contains("simpleError"));
        assert!(text.contains("oops"));
    }

    #[test]
    fn error_without_a_name_prints_rs_message_as_is() {
        let error = runtimelib::ErrorOutput {
            ename: String::new(),
            evalue: "Error:\n! boom".to_string(),
            traceback: vec![],
        };
        let text = format_iopub_content(&JupyterMessageContent::ErrorOutput(error)).unwrap();
        assert!(text.contains("Error:\n! boom"));
        assert!(!text.contains("Error in"));
    }
}
