import * as vscode from 'vscode';
import { setExtensionContext } from './context';
import { ArkSessionManager } from './ark/sessionManager';
import { ArkLanguageService } from './ark/arkLanguageService';
import { CodeExecutor } from './ark/codeExecutor';
import { ArkSidecarManager } from './ark/sidecarManager';
import { ArkCommBackend } from './ark/arkCommBackend';
import { HtmlViewer } from './ark/htmlViewer';
import { PlotManager } from './ark/plotManager';
import { HelpService } from './help/helpService';
import { HelpManager } from './help/helpManager';
import { VariablesService } from './variables/variablesService';
import { ConnectionsService } from './connections/connectionsService';
import { registerConnectionsView } from './connections/connectionsTree';
import { registerDebugger } from './debug/debugSetup';
import { PackageCommands } from './package/packageCommands';
import * as crypto from 'crypto';
import { noticeRExtension } from './rExtension';
import * as path from 'path';
import { JobsService } from './jobs/jobsService';
import type { JobSession } from './jobs/jobsService';
import { registerJobs, runSilently } from './jobs/jobsView';
import type { JobsViewHost } from './jobs/jobsView';
import { RTestController } from './testing/testController';
import { VariablesManager } from './variables/variablesManager';
import { DataExplorerManager } from './dataExplorer/dataExplorerManager';
import * as util from './util';
import type { ArkSessionEntry } from './ark/sessionRegistry';
import * as sessionRegistry from './ark/sessionRegistry';
import { LspSessionFollower } from './ark/lspSessionFollower';
import { getLogger, LogCategory } from './logging/logger';
import { runDoctor } from './doctor';
import { ConfigurationWatcher } from './configurationWatcher';
import { invalidateRBinaryCache } from './rBinaryResolver';
import { UiRpcServer } from './ark/uiRpcServer';
import { VscodeUiHost } from './ark/vscodeUiHost';
import { ConsoleView } from './console/consoleView';
import { NotebookKernels } from './notebook/notebookController';

let sessionManager: ArkSessionManager | undefined;
let languageService: ArkLanguageService | undefined;
let codeExecutor: CodeExecutor | undefined;
let sidecarManager: ArkSidecarManager | undefined;
let plotBackend: ArkCommBackend | undefined;
let htmlViewer: HtmlViewer | undefined;
let plotManager: PlotManager | undefined;
let helpService: HelpService | undefined;
let helpManager: HelpManager | undefined;
let variablesService: VariablesService | undefined;
let variablesManager: VariablesManager | undefined;
let dataExplorerManager: DataExplorerManager | undefined;
let configurationWatcher: ConfigurationWatcher | undefined;
let activeSessionConnectionFile: string | undefined;
/** The session the sidecar follows (set before it attaches: the debugger asks its language). */
let activeSessionEntry: ArkSessionEntry | undefined;

export function activate(context: vscode.ExtensionContext): void {
    setExtensionContext(context);
    context.subscriptions.push(getLogger());

    // Create sidecar manager for plot/comm watching
    sidecarManager = new ArkSidecarManager(
        () => util.resolveSidecarPath(),
        () => util.config().get<number>('krarkode.ark.sidecar.timeoutMs') ?? 30000,
    );
    context.subscriptions.push(sidecarManager);

    // Create plot backend connected to sidecar
    plotBackend = new ArkCommBackend(sidecarManager);
    plotBackend.connect().catch((err) =>
        getLogger().log('runtime', LogCategory.Core, 'error', `Plot backend connection failed: ${err}`),
    );
    context.subscriptions.push(plotBackend);

    // Create HTML viewer for ShowHtmlFile events
    htmlViewer = new HtmlViewer();
    context.subscriptions.push(htmlViewer);

    // Jupyter notebooks run by Ark and ipykernel ("R (Ark)" and "Python" kernels).
    const notebookKernels = new NotebookKernels(
        (message) => getLogger().log('runtime', LogCategory.Core, 'info', message),
        context.asAbsolutePath(path.join('resources', 'python')),
        // The project's R, as a new Console session (sessionManager exists by the first run).
        async () => (await sessionManager?.preferredRBinary()) ?? (await util.getRBinaryPath()),
    );
    context.subscriptions.push(notebookKernels);

    // Create plot manager for display_data plots
    plotManager = new PlotManager(plotBackend);
    context.subscriptions.push(plotManager);

    // The R Session side bar's Plots and Viewer views (krarkode.*.viewColumn = SideBar).
    const plotsSlot = plotManager.createSideBarSlot('krarkodePlots');
    const viewerSlot = htmlViewer.createSideBarSlot('krarkodeViewer');
    context.subscriptions.push(
        plotsSlot,
        viewerSlot,
        vscode.window.registerWebviewViewProvider(plotsSlot.viewId, plotsSlot, {
            webviewOptions: { retainContextWhenHidden: true },
        }),
        vscode.window.registerWebviewViewProvider(viewerSlot.viewId, viewerSlot, {
            webviewOptions: { retainContextWhenHidden: true },
        }),
    );

    // Register serializer so VS Code restores the plot panel on reload
    context.subscriptions.push(
        vscode.window.registerWebviewPanelSerializer('arkPlotManager', {
            async deserializeWebviewPanel(panel: vscode.WebviewPanel, _state: unknown): Promise<void> {
                plotManager?.restorePanel(panel);
            },
        }),
    );

    // Connect sidecar events to HTML viewer
    context.subscriptions.push(
        sidecarManager.onDidShowHtmlFile((params) => {
            void htmlViewer?.showHtmlFile(params);
        }),
        sidecarManager.onDidShowUrl((url) => {
            void htmlViewer?.showUrl(url);
        }),
    );

    // Connect sidecar plot data events to plot manager
    context.subscriptions.push(
        sidecarManager.onDidReceivePlotData((params) => {
            plotManager?.addPlot(params.base64Data, params.mimeType, params.displayId);
        }),
    );

    // Register plot commands
    context.subscriptions.push(
        vscode.commands.registerCommand('krarkode.plot.previous', () => plotManager?.previousPlot()),
        vscode.commands.registerCommand('krarkode.plot.next', () => plotManager?.nextPlot()),
        vscode.commands.registerCommand('krarkode.plot.save', () => plotManager?.savePlot()),
        vscode.commands.registerCommand('krarkode.plot.openInBrowser', () => plotManager?.openInBrowser()),
        vscode.commands.registerCommand('krarkode.plot.clear', () => plotManager?.clearHistory()),
        vscode.commands.registerCommand('krarkode.viewer.openInEditor', () => htmlViewer?.openViewerInEditor()),
    );

    // Variables Service & Manager must be created before setActiveSessionHandler,
    // because the handler may fire synchronously on registration if a session
    // is already active, and it needs variablesService to be available.
    variablesService = new VariablesService(sidecarManager);
    variablesManager = new VariablesManager(context.extensionUri, variablesService);
    context.subscriptions.push(variablesService);
    context.subscriptions.push(variablesManager);
    context.subscriptions.push(vscode.window.registerWebviewViewProvider(VariablesManager.viewType, variablesManager));

    // Connections: every open database connection in R (resources/scripts/connections.R
    // registers them), browsed through Ark's connections comm.
    const connectionsLog = getLogger().createChannel('ui', LogCategory.Connections);
    const connectionsService = new ConnectionsService(sidecarManager, (m) => connectionsLog.appendLine(m));
    context.subscriptions.push(connectionsService, ...registerConnectionsView(connectionsService));

    // R's debugger: breakpoints, browser() and debug() in VS Code's debug UI, on Ark's DAP.
    const rDebugger = registerDebugger(
        sidecarManager,
        () => sessionRegistry.languageOf(activeSessionEntry) === 'r',
        // Steps run in the console as typed (codeExecutor exists by the time R stops).
        (code) => void codeExecutor?.runCode(code),
        context.globalStorageUri.fsPath,
    );
    context.subscriptions.push(...rDebugger.disposables);

    sessionManager = new ArkSessionManager();
    sessionManager.registerCommands(context);

    // Suppress the LSP "closed unexpectedly" warning before a session is killed
    sessionManager.setBeforeSessionStopHandler(() => {
        languageService?.suppressCloseWarning();
    });

    const lspFollower = new LspSessionFollower(
        async () => {
            // A restarted kernel keeps its connection file's path; createdAt is new.
            const r = await sessionRegistry.getActiveRSessionValidated();
            return r && `${r.connectionFilePath}@${r.createdAt}`;
        },
        async () => {
            await languageService?.restart();
        },
        (err) => getLogger().log('runtime', LogCategory.Core, 'error', `LSP restart failed: ${err}`),
    );

    // When active session changes, attach sidecar to connection file
    sessionManager.setActiveSessionHandler((entry: ArkSessionEntry | undefined) => {
        activeSessionEntry = entry;
        const nextConnectionFile = entry?.connectionFilePath;
        const connectionChanged = activeSessionConnectionFile !== nextConnectionFile;
        activeSessionConnectionFile = nextConnectionFile;
        if (connectionChanged) {
            const reason = entry ? 'session changed' : 'session cleared';
            sessionManager?.setKernelStatus(undefined);
            variablesService?.disconnect(reason);
            // Clear plot state from the previous session to prevent cross-session leakage
            plotBackend?.resetForNewSession(reason);
            // Switch per-session panel state — saves current session, loads new one.
            // On window reload we reconnect to the same session and state is kept.
            plotManager?.switchSession(entry?.name);
            helpService?.switchSession(entry?.name);
            if (helpService && !helpService.hasEntries) {
                helpManager?.closePanel();
            }
            dataExplorerManager?.switchSession(entry?.name);
            // Another Console session is in front: Variables shows it.
            if (variablesService) {
                variablesManager?.setSource(variablesService);
            }
            // Re-arm the data explorer reopen trigger for the new session
            pendingDataExplorerReopen = true;
        }
        if (entry && sidecarManager) {
            sidecarManager.attach(entry.connectionFilePath);
            if (!connectionChanged && variablesService && !variablesService.isConnected()) {
                variablesService.refresh();
            }
        } else if (sidecarManager) {
            sidecarManager.stop();
        }

        // Restart the LSP if the R session it uses changed (or it falls back to its
        // background kernel); a Python session never changes it.
        void lspFollower.update();
    });

    codeExecutor = new CodeExecutor(() => languageService?.getClient());
    // Code from a file with breakpoints waits until Ark has them (the first run starts R).
    codeExecutor.setBeforeRun((location) => rDebugger.bridge.whenReady(vscode.Uri.parse(location.uri).fsPath));
    codeExecutor.registerCommands(context);

    // testthat in the Test Explorer, and the package commands (Load All, Document, Test,
    // Check, Install, Build), with the active R session's R.
    const rForTools = async () =>
        (await sessionRegistry.getActiveRSessionValidated())?.rBinaryPath ?? (await util.getRBinaryPath());
    const runInConsole = (code: string) => void codeExecutor?.runCode(code);
    const tests = new RTestController({ rBinary: rForTools, runInConsole });
    context.subscriptions.push(
        tests,
        new PackageCommands({
            rBinary: rForTools,
            runInConsole,
            hasRSession: async () => (await sessionRegistry.getActiveRSessionValidated()) !== undefined,
            runTests: (root) => tests.runAll(root),
        }),
    );

    // Background jobs (src/jobs): R scripts in an R of their own, and the jobs R code
    // reports through rstudioapi's job functions, in the Session side bar.
    const jobsLog = getLogger().createChannel('runtime', LogCategory.Jobs);
    const jobSessions = async (): Promise<JobSession[]> =>
        (await sessionRegistry.loadRegistryValidated())
            .filter((e) => (e.language ?? 'r') === 'r')
            .map((e) => ({ name: e.name, dir: path.dirname(e.connectionFilePath), rBinary: e.rBinaryPath }));
    const jobsViewHost: JobsViewHost = {
        sessions: jobSessions,
        activeSession: async () => {
            const active = await sessionRegistry.getActiveRSessionValidated();
            return active ? (await jobSessions()).find((s) => s.name === active.name) : undefined;
        },
        rBinary: rForTools,
        sidecarPath: () => util.resolveSidecarPath(),
        sidecarEnv: () => ({ ...process.env }),
        log: (message) => jobsLog.appendLine(message),
    };
    const jobs = new JobsService({
        // Global storage, a folder per project: code-server can give a reloaded window a
        // new workspace storage folder, and a job running across a reload must be found.
        storageDir: () =>
            path.join(
                context.globalStorageUri.fsPath,
                'projects',
                crypto.createHash('sha256').update(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '').digest('hex').slice(0, 16),
            ),
        sessions: jobSessions,
        runSilently: async (session, code) => {
            const s = (await jobSessions()).find((x) => x.name === session);
            if (!s) {
                throw new Error(`no session "${session}"`);
            }
            await runSilently(jobsViewHost, path.join(s.dir, 'connection.json'), code);
        },
        runnerScript: context.asAbsolutePath('resources/scripts/job-run.R'),
        log: jobsViewHost.log,
        finished: (job) => {
            if (job.kind !== 'script') {
                return;
            }
            const how = job.state === 'succeeded' ? 'succeeded' : job.state === 'failed' ? 'failed' : 'was stopped';
            const message = `Background job "${job.name}" ${how}.`;
            const shown = job.state === 'failed' ? vscode.window.showWarningMessage(message, 'Show Output') : vscode.window.showInformationMessage(message, 'Show Output');
            void shown.then((pick) => pick && vscode.commands.executeCommand('krarkode.jobs.show', job.id));
        },
        reveal: () => void vscode.commands.executeCommand('krarkodeJobs.focus', { preserveFocus: true }),
    });
    registerJobs(context, jobs, jobsViewHost);
    void noticeRExtension(context);
    jobs.start();
    context.subscriptions.push(jobs);

    // The Console panel tab (src/console): one view for all sessions.
    const consoleView = new ConsoleView(context, sessionManager.consoleHost());
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(ConsoleView.viewType, consoleView, {
            webviewOptions: { retainContextWhenHidden: true },
        }),
        consoleView,
    );
    sessionManager.setConsoleView(consoleView);
    sessionManager.setSessionViewsRevealer(async () => {
        if (util.config().get<boolean>('krarkode.session.showSideBar') === false) {
            return;
        }
        // Creates the views (VS Code can only create a view by focusing it), so that
        // later plots and HTML show in them without moving focus; Variables ends up shown.
        const views = [
            ...(viewerSlot.isCreated || util.config().get<string>('krarkode.html.viewColumn') !== 'SideBar' ? [] : [viewerSlot.viewId]),
            ...(plotsSlot.isCreated || util.config().get<string>('krarkode.plot.viewColumn') !== 'SideBar' ? [] : [plotsSlot.viewId]),
            VariablesManager.viewType,
        ];
        for (const id of views) {
            await vscode.commands.executeCommand(`${id}.focus`);
        }
    });
    const manager = sessionManager;
    codeExecutor.setConsoleRunner((entry, text, location) => manager.runInConsole(entry, text, location));

    // The kernel's front-end requests (rstudioapi calls that wait for an answer), which
    // consoles pass on over a socket: without an answer R would wait forever.
    const uiHost = new VscodeUiHost({
        runCode: async (code) => codeExecutor?.runCode(code),
        focusConsole: async () => sessionManager?.focusActiveConsole(),
    });
    context.subscriptions.push(uiHost);
    const uiRpcLog = (message: string) => getLogger().log('runtime', LogCategory.Session, 'warn', message);
    sessionManager.setUiRpcSocket(
        UiRpcServer.start(uiHost, uiRpcLog).then(
            (server) => {
                context.subscriptions.push(server);
                return server.socketPath;
            },
            (err) => {
                uiRpcLog(`UI RPC server failed to start: ${err}`);
                return undefined;
            },
        ),
    );

    // Register restart command unconditionally; it checks languageService at call time
    context.subscriptions.push(
        vscode.commands.registerCommand('krarkode.restartArkLanguageServer', () => {
            if (!languageService) {
                void vscode.window.showErrorMessage('Ark language server is not running.');
                return;
            }
            languageService.restart().catch((err) =>
                getLogger().log('runtime', LogCategory.Core, 'error', `LSP restart failed: ${err}`),
            );
        }),
    );

    if (util.config().get<boolean>('krarkode.ark.lsp.enabled') ?? true) {
        languageService = new ArkLanguageService();
        // Not pushed to context.subscriptions — deactivate() handles disposal
    }

    // Centralized configuration change handler
    configurationWatcher = new ConfigurationWatcher({
        enableLsp: () => {
            if (languageService) {
                return;
            }
            languageService = new ArkLanguageService();
            getLogger().log('runtime', LogCategory.Core, 'info', 'LSP enabled by configuration change');
        },
        disableLsp: () => {
            if (!languageService) {
                return;
            }
            languageService.dispose();
            languageService = undefined;
            getLogger().log('runtime', LogCategory.Core, 'info', 'LSP disabled by configuration change');
        },
        isLspEnabled: () => !!languageService,
        restartLsp: () => {
            if (languageService) {
                languageService.restart().catch((err) =>
                    getLogger().log('runtime', LogCategory.Core, 'error', `LSP restart failed: ${err}`),
                );
            }
        },
        setPlotMaxHistory: (value: number) => {
            plotManager?.setMaxHistory(value);
        },
        invalidateRBinaryCache,
    });
    context.subscriptions.push(configurationWatcher);

    context.subscriptions.push(codeExecutor);
    context.subscriptions.push(sessionManager);

    context.subscriptions.push(
        vscode.commands.registerCommand('krarkode.doctor', () => runDoctor()),
    );

    // Track whether we need to reopen data explorer panels on first idle
    let pendingDataExplorerReopen = true;

    context.subscriptions.push(
        sidecarManager.onDidChangeKernelStatus((status) => {
            sessionManager?.setKernelStatus(status);
            // When kernel becomes idle for the first time after (re)connect,
            // trigger View() for any restored data explorer panels.
            if (status === 'idle' && pendingDataExplorerReopen) {
                pendingDataExplorerReopen = false;
                dataExplorerManager?.reopenRestoredPanels();
            }
        }),
    );

    // When the sidecar detects the kernel's tmux window is gone (e.g. q()),
    // suppress the LSP warning and trigger immediate registry cleanup.
    context.subscriptions.push(
        sidecarManager.onDidDetectKernelDeath(() => {
            languageService?.suppressCloseWarning();
            void sessionManager?.handleKernelDeath();
        }),
    );

    // Track help comm ID
    let helpCommId: string | undefined;

    helpService = new HelpService(context.extensionUri, (request) => {
        if (helpCommId && sidecarManager) {
            sidecarManager.sendCommMessage(helpCommId, request);
        } else {
            const message = 'Help communication channel not available. Start or attach an Ark session.';
            helpManager?.showErrorBanner(message, 'Use "Krarkode: Create Ark Session" to start an R session.');
            void vscode.window
                .showErrorMessage(message, 'Create Ark Session', 'Open Sidecar Logs')
                .then((selection) => {
                    if (selection === 'Create Ark Session') {
                        void vscode.commands.executeCommand('krarkode.createArkSession');
                    } else if (selection === 'Open Sidecar Logs') {
                        getLogger().show('sidecar');
                    }
                });
        }
    });

    helpManager = new HelpManager(context.extensionUri, helpService);
    context.subscriptions.push(helpManager);

    // Register serializer so VS Code restores the help panel on reload
    context.subscriptions.push(
        vscode.window.registerWebviewPanelSerializer('krarkode.help', {
            async deserializeWebviewPanel(panel: vscode.WebviewPanel, _state: unknown): Promise<void> {
                helpManager?.restorePanel(panel);
            },
        }),
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('krarkode.help.open', () => {
            helpManager?.showHelp(true);
        }),
        vscode.commands.registerCommand('krarkode.help.showAtCursor', async () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor) {
                return;
            }
            const selection = editor.selection;
            let topic: string | undefined;
            if (!selection.isEmpty) {
                topic = editor.document.getText(selection).trim();
            } else {
                const wordRange = editor.document.getWordRangeAtPosition(selection.active);
                if (wordRange) {
                    topic = editor.document.getText(wordRange).trim();
                }
            }
            if (!topic) {
                void vscode.window.showWarningMessage('No word found at cursor position.');
                return;
            }
            util.logDebug(`Looking up help for topic: ${topic}`);
            helpManager?.showHelp(true);
            await helpService?.showHelpTopic(topic);
        }),
    );

    context.subscriptions.push(
        sidecarManager.onDidOpenHelpComm((e) => {
            helpCommId = e.commId;
            util.logDebug(`Help comm opened: ${helpCommId}`);
        }),
        sidecarManager.onDidShowHelp((e) => {
            void helpService?.showHelpContent(e.content, e.kind, e.focus);
        }),
    );

    // Variables Service & Manager are created earlier (before setActiveSessionHandler).

    dataExplorerManager = new DataExplorerManager(context.extensionUri, sidecarManager);
    context.subscriptions.push(dataExplorerManager);

    // Variables for notebooks: a second sidecar on the active notebook's kernel, with
    // only the Variables and Data Explorer comms (its plots stay in its cells). The
    // Variables view shows it while a notebook is the active editor, as Positron's
    // follows the foreground session, and the Console session's otherwise.
    const notebookSidecar = new ArkSidecarManager(
        () => util.resolveSidecarPath(),
        () => util.config().get<number>('krarkode.ark.sidecar.timeoutMs') ?? 30000,
        true,
    );
    const notebookVariables = new VariablesService(notebookSidecar);
    const notebookDataExplorer = new DataExplorerManager(context.extensionUri, notebookSidecar);
    variablesManager?.addSource(notebookVariables);
    context.subscriptions.push(
        notebookSidecar,
        notebookVariables,
        notebookDataExplorer,
        notebookSidecar.onDidOpenDataExplorerComm((e) => notebookDataExplorer.open(e.commId, e.data)),
    );
    const showConsoleVariables = () => {
        if (variablesService) {
            variablesManager?.setSource(variablesService);
        }
    };
    const followNotebook = async () => {
        const notebook = vscode.window.activeNotebookEditor?.notebook;
        const kernel = notebook?.notebookType === 'jupyter-notebook' ? await notebookKernels.connectionFileFor(notebook) : undefined;
        if (!notebook || !kernel) {
            if (!notebook) {
                notebookSidecar.stop();
            }
            showConsoleVariables();
            return;
        }
        notebookSidecar.attach(kernel.file);
        variablesManager?.setSource(notebookVariables, path.basename(notebook.uri.path));
    };
    context.subscriptions.push(
        vscode.window.onDidChangeActiveNotebookEditor(() => void followNotebook()),
        notebookKernels.onDidChangeKernels(() => void followNotebook()),
        // A text editor (not a notebook's cell) brings back the Console session's.
        vscode.window.onDidChangeActiveTextEditor((editor) => {
            if (editor && editor.document.uri.scheme !== 'vscode-notebook-cell') {
                showConsoleVariables();
            }
        }),
    );

    // Register serializer so VS Code restores data explorer panels on reload
    context.subscriptions.push(
        vscode.window.registerWebviewPanelSerializer('krarkodeDataExplorer', {
            async deserializeWebviewPanel(panel: vscode.WebviewPanel, state: unknown): Promise<void> {
                dataExplorerManager?.restorePanel(panel, state);
            },
        }),
    );

    context.subscriptions.push(
        sidecarManager.onDidOpenDataExplorerComm((e) => {
            dataExplorerManager?.open(e.commId, e.data);
        }),
    );
}

export function deactivate(): void {
    languageService?.dispose();
    languageService = undefined;
    codeExecutor?.dispose();
    codeExecutor = undefined;
    htmlViewer?.dispose();
    htmlViewer = undefined;
    plotManager?.dispose();
    plotManager = undefined;
    plotBackend?.dispose();
    plotBackend = undefined;
    sidecarManager?.dispose();
    sidecarManager = undefined;
    sessionManager?.dispose();
    sessionManager = undefined;
    helpManager?.dispose();
    helpManager = undefined;
    helpService?.dispose();
    helpService = undefined;
    dataExplorerManager?.dispose();
    dataExplorerManager = undefined;
    configurationWatcher?.dispose();
    configurationWatcher = undefined;
}
