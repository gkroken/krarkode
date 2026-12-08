use clap::{Parser, Subcommand};

#[derive(Parser, Debug)]
#[command(
    name = "vscode-r-ark-sidecar",
    about = "Ark kernel sidecar for VS Code R extension"
)]
pub(crate) struct Cli {
    #[command(subcommand)]
    pub(crate) command: Command,
}

#[derive(Subcommand, Debug)]
pub(crate) enum Command {
    /// Start LSP mode: open comm and retrieve LSP port
    Lsp {
        /// Path to Jupyter connection file
        #[arg(long)]
        connection_file: String,

        /// IP address to bind the LSP server
        #[arg(long)]
        ip_address: String,

        /// Timeout in milliseconds
        #[arg(long, default_value_t = DEFAULT_TIMEOUT_MS)]
        timeout_ms: u64,
    },

    /// Execute R code via the kernel
    Execute {
        /// Path to Jupyter connection file
        #[arg(long)]
        connection_file: String,

        /// R code to execute
        #[arg(long)]
        code: String,

        /// Code is base64 encoded
        #[arg(long, default_value_t = false)]
        code_base64: bool,

        /// Silent (Jupyter's silent, no history): nothing shows in the console, and the
        /// prompt isn't counted (background jobs copying objects in and out)
        #[arg(long, default_value_t = false)]
        silent: bool,

        /// Wait for kernel to return to idle
        #[arg(long, default_value_t = false)]
        wait_for_idle: bool,

        /// Timeout in milliseconds
        #[arg(long, default_value_t = DEFAULT_TIMEOUT_MS)]
        timeout_ms: u64,
    },

    /// Watch for plot updates from the kernel
    WatchPlot {
        /// Path to Jupyter connection file
        #[arg(long)]
        connection_file: String,

        /// Only the Variables and Data Explorer comms (a notebook's kernel: no UI comm,
        /// so its plots stay in its cells, and no help comm)
        #[arg(long, default_value_t = false)]
        variables_only: bool,

        /// Timeout in milliseconds
        #[arg(long, default_value_t = DEFAULT_TIMEOUT_MS)]
        timeout_ms: u64,
    },

    /// Check kernel liveness
    Check {
        /// Path to Jupyter connection file
        #[arg(long)]
        connection_file: String,

        /// Timeout in milliseconds
        #[arg(long, default_value_t = DEFAULT_TIMEOUT_MS)]
        timeout_ms: u64,
    },

    /// Interactive R console REPL
    Console {
        /// Path to Jupyter connection file
        #[arg(long)]
        connection_file: String,

        /// Path to the R binary (displayed in startup banner)
        #[arg(long)]
        r_binary_path: Option<String>,

        /// Unix socket where the extension answers the kernel's front-end requests
        /// (`rpc_request` on the stdin channel: rstudioapi calls such as
        /// documentSaveAll or askForPassword). Without it they get an error reply.
        #[arg(long)]
        ui_rpc_socket: Option<String>,
    },

    /// The console's kernel loop over JSON lines on stdin/stdout, for a front end of
    /// its own (console/repl.rs)
    Repl {
        /// Path to Jupyter connection file
        #[arg(long)]
        connection_file: String,

        /// Unix socket where the extension answers the kernel's front-end requests
        #[arg(long)]
        ui_rpc_socket: Option<String>,

        /// The kernel's language: "r" (Ark: R's version, Ark's LSP for completion,
        /// R-style errors) or "python" (ipykernel: kernel_info, complete_request,
        /// Python's own traceback)
        #[arg(long, default_value = "r")]
        language: String,

        /// For a notebook: each output as a Jupyter output ({"type": "cell_output"}),
        /// images included, instead of text for the Console; no completion
        #[arg(long)]
        notebook: bool,
    },
}

pub(crate) const LSP_COMM_TARGET: &str = "positron.lsp";
pub(crate) const PLOT_COMM_TARGET: &str = "positron.plot";
pub(crate) const UI_COMM_TARGET: &str = "positron.ui";
pub(crate) const HELP_COMM_TARGET: &str = "positron.help";
pub(crate) const VARIABLES_COMM_TARGET: &str = "positron.variables";
pub(crate) const DATA_EXPLORER_COMM_TARGET: &str = "positron.dataExplorer";
// Ark names its connection comms "positron.connection" (r_connection.rs), though the
// protocol file is connections_comm.
pub(crate) const CONNECTIONS_COMM_TARGET: &str = "positron.connection";
pub(crate) const DEFAULT_TIMEOUT_MS: u64 = 15000;
pub(crate) const SUPPORTED_SIGNATURE_SCHEME: &str = "hmac-sha256";
