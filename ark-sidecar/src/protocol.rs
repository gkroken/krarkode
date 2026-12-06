use serde::Serialize;
use serde_json::Value;
use tracing::{debug, error};

#[derive(Debug, Serialize)]
#[serde(tag = "event", rename_all = "snake_case")]
pub(crate) enum SidecarEvent {
    LspPort {
        port: u16,
    },
    Error {
        message: String,
    },
    KernelStatus {
        status: String,
    },
    Alive,
    CommOpen {
        comm_id: String,
        target_name: String,
        data: Value,
    },
    UiCommOpen {
        comm_id: String,
        target_name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        data: Option<Value>,
    },
    HelpCommOpen {
        comm_id: String,
        target_name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        data: Option<Value>,
    },
    VariablesCommOpen {
        comm_id: String,
        target_name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        data: Option<Value>,
    },
    DataExplorerCommOpen {
        comm_id: String,
        target_name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        data: Option<Value>,
    },
    /// A connection the kernel opened (Positron's connections comm, "positron.connection": Ark opens one per
    /// connection registered with its connectionObserver).
    ConnectionsCommOpen {
        comm_id: String,
        target_name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        data: Option<Value>,
    },
    CommMsg {
        comm_id: String,
        data: Value,
    },
    CommClose {
        comm_id: String,
    },
    ShowHtmlFile {
        comm_id: String,
        data: Value,
    },
    ShowHelp {
        comm_id: String,
        data: Value,
    },
    /// Ark's UI comm asks to show a URL (a Shiny app, a local web server).
    ShowUrl {
        comm_id: String,
        data: Value,
    },
    DisplayData {
        data: String,
        display_id: Option<String>,
    },
    UpdateDisplayData {
        data: String,
        display_id: Option<String>,
    },
}

pub(crate) fn emit_event(event: SidecarEvent) {
    debug!(event = ?event, "Sidecar: emitting event");
    match serde_json::to_string(&event) {
        Ok(payload) => println!("{payload}"),
        Err(err) => error!(error = ?err, "Sidecar: failed to serialize event"),
    }
}

#[cfg(test)]
mod tests {
    use super::SidecarEvent;
    use serde_json::json;

    #[test]
    fn show_url_is_sent_as_its_own_event() {
        let event = SidecarEvent::ShowUrl {
            comm_id: "ui".to_string(),
            data: json!({"method": "show_url", "params": {"url": "http://127.0.0.1:7654/"}}),
        };
        assert_eq!(
            serde_json::to_value(&event).unwrap(),
            json!({"event": "show_url", "comm_id": "ui", "data": {"method": "show_url", "params": {"url": "http://127.0.0.1:7654/"}}})
        );
    }
}
