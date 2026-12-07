import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import * as vscode from 'vscode';
import * as util from '../util';
import * as sessionRegistry from './sessionRegistry';
import type { ArkConsoleDriver, ArkSessionEntry } from './sessionRegistry';
import { getRBinaryPath } from '../util';
import { collectRBinaryCandidates } from '../rBinaryResolver';
import { getLogger, LogCategory } from '../logging/logger';
import { formatArkRustLog, formatSidecarRustLog, getArkLogLevel } from './arkLogLevel';
import { buildArkAttachScript, buildArkStartupScript, rStringLiteral } from './announceScripts';
import * as tmuxUtil from './tmuxUtil';
import type { ConsoleHost, ConsoleView } from '../console/consoleView';
import { dedent, nextStatementLine, pythonStatementAt } from '../python/pythonStatement';
import { findPythonInterpreter, hasIpykernel, installIpykernel, pythonKernelCommand, pythonStartupScript } from '../python/pythonKernel';
import type { CodeLocation } from '../console/replClient';
import { getExtensionContext } from '../context';
import { describeInstall, preferredInstall, renvRVersion } from '../rVersions';

type ArkKernelStatus = 'idle' | 'busy' | 'starting' | 'reconnecting' | 'unknown';

type StatusMenuItem = vscode.QuickPickItem & { action?: () => Promise<void> };

interface ArkAnnouncePayload {
    sessionName?: string;
    connectionFilePath?: string;
    pid?: number;
    startedAt?: string;
}

const DEFAULT_SIGNATURE_SCHEME = 'hmac-sha256';

function nowIso(): string {
    return new Date().toISOString();
}

function normalizeSessionName(value: string): string {
    return value.trim().replace(/[\\/]/g, '-').replace(/\s+/g, '-');
}

function shellEscape(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
}

function renderTemplate(template: string, values: Record<string, string>): string {
    return template.replace(/\{(\w+)\}/g, (_match, key: string) => {
        return values[key] ?? '';
    });
}

function renderShellTemplate(template: string, values: Record<string, string>): string {
    const escaped: Record<string, string> = {};
    for (const [key, value] of Object.entries(values)) {
        escaped[key] = shellEscape(value);
    }
    return renderTemplate(template, escaped);
}

export class ArkSessionManager {
    private readonly outputChannel = getLogger().createChannel('runtime', LogCategory.Session);
    private readonly statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    /** The R version: the active R session's, else what a new session would start; picks another. */
    private readonly rVersionItem = vscode.window.createStatusBarItem('krarkode.rVersion', vscode.StatusBarAlignment.Right, 101);
    /** Said once per window: which R renv.lock asked for. */
    private toldRenv = false;
    private uiRpcSocket: Promise<string | undefined> = Promise.resolve(undefined);
    private onActiveSessionChanged?: (entry: ArkSessionEntry | undefined) => void;
    private onBeforeSessionStop?: () => void;
    private kernelStatus: ArkKernelStatus | undefined;
    private statusQuickPick: vscode.QuickPick<StatusMenuItem> | undefined;
    private consoleView: ConsoleView | undefined;
    /** The session the status bar, variables and plots follow (setActiveSession). */
    private activeEntryName: string | undefined;
    /** Each session's R, for a restart after the session is gone from the registry. */
    private readonly rBinaryOf = new Map<string, string | undefined>();
    /** Each session's label, for a restart after the session is gone from the registry. */
    private readonly labelOf = new Map<string, string | undefined>();
    /** Where krarkode_ipython.py is (Variables for Python sessions). */
    private pythonModuleDir: string | undefined;
    /** Each session's language and Python, for a restart after it left the registry. */
    private readonly kernelOf = new Map<string, { language?: sessionRegistry.SessionLanguage; pythonPath?: string }>();

    constructor() {
        this.statusBarItem.command = 'krarkode.showArkSessionMenu';
        this.updateStatusBar(undefined);
        this.statusBarItem.show();
        this.rVersionItem.name = 'R Version';
        this.rVersionItem.command = 'krarkode.selectRVersion';
    }

    registerCommands(context: vscode.ExtensionContext): void {
        this.pythonModuleDir = path.join(context.extensionPath, 'resources', 'python');
        context.subscriptions.push(
            // A name only from code (no session yet, or a restart); the palette passes none.
            vscode.commands.registerCommand('krarkode.createArkSession', (name?: unknown) =>
                // From code (running code with no session): the editor keeps focus.
                typeof name === 'string' ? this.createSession(name, undefined, 'editor') : this.createSession(),
            ),
            // In the terminal console, clicking into a session's console makes it the active session.
            vscode.window.onDidChangeActiveTerminal(async (terminal) => {
                const m = terminal && /^Ark Console: (.+)$/.exec(terminal.name);
                if (!m || sessionRegistry.getActiveSessionName() === m[1]) {
                    return;
                }
                const entry = (await sessionRegistry.loadRegistryValidated()).find((e) => e.name === m[1]);
                if (entry) {
                    this.setActiveSession(entry);
                }
            }),
            vscode.commands.registerCommand('krarkode.createPythonSession', () =>
                this.createSession(undefined, undefined, 'console', undefined, { language: 'python' }),
            ),
            vscode.commands.registerCommand('krarkode.runPythonSelection', (code?: unknown) =>
                typeof code === 'string' ? this.runPython(code) : this.runPythonFromEditor(),
            ),
            vscode.commands.registerCommand('krarkode.createNamedArkSession', async () => {
                const name = await vscode.window.showInputBox({
                    prompt: 'Name for the new Ark session (in Atelier, the name of a saved workspace brings it back)',
                    placeHolder: 'analysis',
                    ignoreFocusOut: true,
                    validateInput: (value) => (value.trim() === '' ? 'A name is needed.' : undefined),
                });
                if (name) {
                    await this.createSession(name);
                }
            }),
            vscode.commands.registerCommand('krarkode.renameArkSession', (name?: unknown) =>
                this.renameSession(typeof name === 'string' ? name : undefined),
            ),
            vscode.commands.registerCommand('krarkode.attachArkSession', () => this.attachSession()),
            vscode.commands.registerCommand('krarkode.openArkConsole', () => this.openConsole()),
            vscode.commands.registerCommand('krarkode.stopArkSession', () => this.stopSession()),
            vscode.commands.registerCommand('krarkode.interruptArkSession', () => this.interruptSession()),
            vscode.commands.registerCommand('krarkode.showArkSessionMenu', () => this.showStatusMenu()),
            vscode.commands.registerCommand('krarkode.switchArkSession', () => this.switchSession()),
            vscode.commands.registerCommand('krarkode.interruptActiveArkSession', () => this.interruptActiveSession()),
            vscode.commands.registerCommand('krarkode.stopActiveArkSession', () => this.stopActiveSession()),
            vscode.commands.registerCommand('krarkode.copyArkConnectionFile', () => this.copyActiveConnectionFile()),
            vscode.commands.registerCommand('krarkode.selectRVersion', () => this.selectRVersion()),
            vscode.window.onDidChangeActiveTextEditor(() => void this.updateRVersionItem()),
        );
        void this.updateRVersionItem();
    }

    private async openConsole(): Promise<void> {
        const registry = await sessionRegistry.loadRegistryValidated();
        this.syncAfterValidation(registry);
        if (registry.length === 0) {
            void vscode.window.showInformationMessage('No Ark sessions found. Use "Create Ark session" first.');
            return;
        }
        const selected = await vscode.window.showQuickPick(
            registry.map((entry) => ({ label: sessionRegistry.displayName(entry), name: entry.name })),
            {
                placeHolder: 'Select an Ark session',
            },
        );
        if (!selected) {
            return;
        }

        const entry = registry.find((item) => item.name === selected.name);
        if (!entry) {
            return;
        }

        await this.openConsoleForEntry(entry);
    }

    dispose(): void {
        this.outputChannel.dispose();
        this.statusBarItem.dispose();
        this.rVersionItem.dispose();
        this.statusQuickPick?.dispose();
    }

    async setActiveSessionHandler(handler: (entry: ArkSessionEntry | undefined) => void): Promise<void> {
        this.onActiveSessionChanged = handler;
        // Initialize with current active session
        const current = await sessionRegistry.getActiveSessionValidated();
        if (current) {
            this.activeEntryName = current.name;
            this.updateStatusBar(current);
            handler(current);
        }
    }

    setBeforeSessionStopHandler(handler: () => void): void {
        this.onBeforeSessionStop = handler;
    }

    /**
     * Handle kernel death detected by the sidecar (e.g. after q()).
     * Validates the registry to prune dead entries and clears the active
     * session if it was pruned.
     */
    public async handleKernelDeath(): Promise<void> {
        this.outputChannel.appendLine('Kernel death detected; validating registry and cleaning up.');
        const registry = await sessionRegistry.loadRegistryValidated();
        this.syncAfterValidation(registry);
        void vscode.window.showInformationMessage('Ark R session ended.');
    }

    public setKernelStatus(status: string | undefined): void {
        const normalized = this.normalizeKernelStatus(status);
        if (this.kernelStatus === normalized) {
            return;
        }
        this.kernelStatus = normalized;
        this.outputChannel.appendLine(`Kernel status updated: ${normalized ?? 'unknown'}`);
        this.updateStatusBar(sessionRegistry.getActiveSession());
        this.updateStatusQuickPick();
    }

    private updateStatusBar(entry: ArkSessionEntry | undefined): void {
        if (entry) {
            const status = this.formatKernelStatus();
            this.statusBarItem.text = `${status.icon} ${sessionRegistry.displayName(entry)}: ${status.label}`;
            this.statusBarItem.tooltip = this.buildStatusTooltip(entry, status);
            this.statusBarItem.backgroundColor = undefined;
        } else {
            this.statusBarItem.text = `$(circle-slash) No session`;
            this.statusBarItem.tooltip = this.buildStatusTooltip(undefined, this.formatKernelStatus());
            this.statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
        }
        this.statusBarItem.show();
    }

    private buildStatusTooltip(
        entry: ArkSessionEntry | undefined,
        status: { icon: string; label: string },
    ): vscode.MarkdownString {
        const pidLabel = entry?.pid ? String(entry.pid) : 'unknown';
        const nameLabel = entry?.name ?? 'No active session';
        const connectionFile = entry?.connectionFilePath;
        const actions = [
            `[$(plug) Attach](command:krarkode.attachArkSession)`,
            `[$(arrow-swap) Switch](command:krarkode.switchArkSession)`,
        ];
        if (entry?.pid) {
            actions.push(`[$(debug-pause) Interrupt](command:krarkode.interruptActiveArkSession)`);
        }
        actions.push(`[$(stop-circle) Kill](command:krarkode.stopActiveArkSession)`);
        const md = new vscode.MarkdownString(
            `**Ark Session**\n\n` +
                `- Status: ${status.label}\n` +
                `- Session: ${nameLabel}\n` +
                `- PID: ${pidLabel}\n` +
                `- Connection: ${connectionFile ? '[Copy connection file](command:krarkode.copyArkConnectionFile)' : 'Not available'}\n\n` +
                actions.join(' | '),
        );
        md.isTrusted = true;
        md.supportThemeIcons = true;
        return md;
    }

    private async copyActiveConnectionFile(): Promise<void> {
        const entry = await sessionRegistry.getActiveSessionValidated();
        if (!entry?.connectionFilePath) {
            void vscode.window.showWarningMessage('No active Ark connection file to copy.');
            return;
        }

        this.outputChannel.appendLine(`Copying connection file for ${entry.name}.`);
        await vscode.env.clipboard.writeText(entry.connectionFilePath);
        void vscode.window.showInformationMessage('Ark connection file path copied to clipboard.');
    }

    private async showStatusMenu(): Promise<void> {
        this.outputChannel.appendLine('Opening Ark status popup.');
        if (this.statusQuickPick) {
            this.updateStatusQuickPick();
            this.statusQuickPick.show();
            return;
        }

        const quickPick = vscode.window.createQuickPick<StatusMenuItem>();
        quickPick.title = 'Ark Status';
        quickPick.placeholder = 'Ark session actions';
        quickPick.matchOnDescription = true;
        quickPick.matchOnDetail = true;
        quickPick.ignoreFocusOut = true;
        quickPick.items = this.buildStatusMenuItems();

        quickPick.onDidAccept(async () => {
            const selection = quickPick.selectedItems[0];
            if (!selection?.action) {
                this.outputChannel.appendLine('Status popup: no action selected.');
                quickPick.hide();
                return;
            }

            this.outputChannel.appendLine(`Status popup action: ${selection.label}`);
            quickPick.busy = true;
            try {
                await selection.action();
            } finally {
                quickPick.busy = false;
            }
            quickPick.hide();
        });

        quickPick.onDidHide(() => {
            this.outputChannel.appendLine('Ark status popup hidden.');
            quickPick.dispose();
            if (this.statusQuickPick === quickPick) {
                this.statusQuickPick = undefined;
            }
        });

        this.statusQuickPick = quickPick;
        quickPick.show();
    }

    private updateStatusQuickPick(): void {
        if (!this.statusQuickPick) {
            return;
        }
        this.outputChannel.appendLine('Refreshing Ark status popup.');
        this.statusQuickPick.items = this.buildStatusMenuItems();
    }

    private buildStatusMenuItems(): StatusMenuItem[] {
        const activeSession = sessionRegistry.getActiveSession();
        const status = this.formatKernelStatus();
        const pidLabel = activeSession?.pid ? String(activeSession.pid) : 'unknown';
        const connectionFile = activeSession?.connectionFilePath ?? 'N/A';
        const items: StatusMenuItem[] = [];

        if (activeSession) {
            items.push({
                label: `$(info) ${sessionRegistry.displayName(activeSession)}`,
                description: `Status: ${status.label}`,
                detail: `PID: ${pidLabel} | ${connectionFile}`,
            });
        } else {
            items.push({
                label: 'No active Ark session',
                detail: 'Attach or switch a session to connect.',
            });
        }

        items.push({ label: 'Actions', kind: vscode.QuickPickItemKind.Separator });
        items.push({
            label: 'Attach current console',
            description: 'Use active terminal',
            action: async () => {
                this.outputChannel.appendLine('Status popup: attach current console.');
                await this.attachSession();
            },
        });
        items.push({
            label: 'Switch session',
            description: 'Choose from registry',
            action: async () => {
                this.outputChannel.appendLine('Status popup: switch session.');
                await this.switchSession();
            },
        });

        if (activeSession) {
            items.push({ label: 'Active Session', kind: vscode.QuickPickItemKind.Separator });
            items.push({
                label: 'Interrupt active session',
                description: 'Send Ctrl+C',
                action: async () => {
                    this.outputChannel.appendLine('Status popup: interrupt active session.');
                    await this.interruptActiveSession();
                },
            });
            items.push({
                label: 'Kill active session',
                description: 'Stop kernel',
                action: async () => {
                    this.outputChannel.appendLine('Status popup: kill active session.');
                    await this.stopActiveSession();
                },
            });
        }

        return items;
    }

    /**
     * After a validated registry load, check if the active session was pruned
     * and sync the status bar / tooltip accordingly.
     */
    private syncAfterValidation(validatedRegistry: ArkSessionEntry[]): void {
        const activeName = sessionRegistry.getActiveSessionName();
        if (activeName && !validatedRegistry.find((e) => e.name === activeName)) {
            this.outputChannel.appendLine(`Active session "${activeName}" was pruned; clearing status bar.`);
            this.setActiveSession(undefined);
        }
    }

    private normalizeKernelStatus(status: string | undefined): ArkKernelStatus | undefined {
        if (!status) {
            return undefined;
        }
        switch (status) {
            case 'idle':
            case 'busy':
            case 'starting':
            case 'reconnecting':
            case 'unknown':
                return status;
            default:
                return 'unknown';
        }
    }

    private formatKernelStatus(): { icon: string; label: string } {
        const status = this.kernelStatus ?? 'unknown';
        switch (status) {
            case 'idle':
                return { icon: '$(check)', label: 'Idle' };
            case 'busy':
                return { icon: '$(sync~spin)', label: 'Busy' };
            case 'starting':
                return { icon: '$(clock)', label: 'Starting' };
            case 'reconnecting':
                return { icon: '$(sync)', label: 'Reconnecting' };
            default:
                return { icon: '$(question)', label: 'Unknown' };
        }
    }

    private getArkPath(): string {
        return util.resolveArkPath();
    }

    private getConsoleDriver(): ArkConsoleDriver {
        return 'tmux';
    }

    private getConsoleCommandTemplate(): string {
        return (
            util.config().get<string>('krarkode.ark.console.commandTemplate') ||
            '{sidecarPath} console --connection-file {connectionFile}'
        );
    }

    private getKernelCommandTemplate(): string {
        return (
            util.config().get<string>('krarkode.ark.kernel.commandTemplate') ||
            '{arkPath} --connection_file {connectionFile} --session-mode console --startup-file {startupFile}'
        );
    }

    private getStartupFileTemplate(): string {
        return (
            util.config().get<string>('krarkode.ark.kernel.startupFileTemplate') || '{sessionsDir}/{name}/init-ark.R'
        );
    }

    private getTmuxWindowName(name: string): string {
        const normalized = normalizeSessionName(name);
        return normalized || 'ark';
    }

    private getManageKernel(): boolean {
        return util.config().get<boolean>('krarkode.ark.tmux.manageKernel') ?? true;
    }

    private getActiveTerminal(): vscode.Terminal | undefined {
        return vscode.window.activeTerminal;
    }


    private setActiveSession(entry: ArkSessionEntry | undefined): void {
        this.activeEntryName = entry?.name;
        sessionRegistry.setActiveSessionName(entry?.name);
        this.kernelStatus = undefined;
        this.updateStatusBar(entry);
        this.updateStatusQuickPick();
        this.onActiveSessionChanged?.(entry);
        void this.updateRVersionItem();
        if (this.usePanelConsole()) {
            void this.consoleView?.follow(entry?.name);
        }
    }

    /** krarkode.ark.console.ui: the Console panel (default) or a terminal. */
    private usePanelConsole(): boolean {
        return this.consoleView !== undefined && util.config().get<string>('krarkode.ark.console.ui') !== 'terminal';
    }

    setConsoleView(view: ConsoleView): void {
        this.consoleView = view;
    }

    private revealSessionViews: () => Promise<void> = async () => undefined;

    /** Shows the R Session side bar (Variables, Plots, Viewer) when a session starts. */
    setSessionViewsRevealer(reveal: () => Promise<void>): void {
        this.revealSessionViews = reveal;
    }

    /** What the Console view needs from here. */
    consoleHost(): ConsoleHost {
        return {
            sessions: async () =>
                (await sessionRegistry.loadRegistryValidated()).map((e) => ({
                    id: e.name,
                    label: sessionRegistry.displayName(e),
                    language: sessionRegistry.languageOf(e),
                })),
            rename: (name) => this.renameSession(name),
            connectionFile: async (name) =>
                (await sessionRegistry.loadRegistryValidated()).find((e) => e.name === name)?.connectionFilePath,
            sidecarPath: () => util.resolveSidecarPath(),
            uiRpcSocket: () => this.uiRpcSocket,
            sidecarEnv: () => {
                const directive = formatSidecarRustLog(getArkLogLevel());
                const env = { ...process.env };
                if (directive) {
                    env.RUST_LOG = env.RUST_LOG ? `${env.RUST_LOG},${directive}` : directive;
                }
                return env;
            },
            activeName: () => this.activeEntryName,
            activate: async (name) => {
                const entry = (await sessionRegistry.loadRegistryValidated()).find((e) => e.name === name);
                if (entry) {
                    await sessionRegistry.updateSessionAttachmentValidated(entry.name, nowIso());
                    this.setActiveSession(entry);
                }
            },
            newSession: (language, rBinary) =>
                this.createSession(undefined, rBinary, 'console', undefined, language ? { language } : {}),
            rVersions: () => this.rVersionItems(),
            restart: (name) => this.restartSession(name),
            stop: async (name) => {
                const entry = (await sessionRegistry.loadRegistryValidated()).find((e) => e.name === name);
                if (entry) {
                    await this.stopSessionEntry(entry);
                } else {
                    this.consoleView?.forget(name);
                }
            },
            log: (message) => this.outputChannel.appendLine(message),
        };
    }

    /**
     * Runs code in the session's console: the Console panel, or the session's own
     * console terminal (falling back to the active terminal).
     */
    async runInConsole(
        entry: ArkSessionEntry,
        text: string,
        location?: CodeLocation,
    ): Promise<vscode.Terminal | undefined | 'done'> {
        if (this.usePanelConsole()) {
            // e.g. after a window reload: the code's session becomes the one the status
            // bar, variables and plots follow.
            if (this.activeEntryName !== entry.name) {
                this.setActiveSession(entry);
            }
            await this.consoleView!.execute(entry.name, text, location);
            return 'done';
        }
        const own = vscode.window.terminals
            .filter((t) => t.name === `Ark Console: ${entry.name}` && t.exitStatus === undefined)
            .pop();
        own?.show(true);
        return own ?? vscode.window.activeTerminal;
    }

    /**
     * Ctrl+Enter in a Python file, as in Positron: the selection, else the statement at
     * the cursor (then the cursor moves to the next one), in the Python session the
     * Console last used, starting one if there is none.
     */
    private async runPythonFromEditor(): Promise<void> {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            return;
        }
        let code: string;
        if (!editor.selection.isEmpty) {
            code = editor.document.getText(editor.selection);
        } else {
            const lines = editor.document.getText().split(/\r?\n/);
            const range = pythonStatementAt(lines, editor.selection.active.line);
            if (!range) {
                return;
            }
            code = lines.slice(range.start, range.end + 1).join('\n');
            const next = nextStatementLine(lines, range.end);
            if (next >= editor.document.lineCount) {
                const last = editor.document.lineAt(editor.document.lineCount - 1);
                await editor.edit((e) => e.insert(last.range.end, '\n'));
            }
            const target = new vscode.Position(Math.min(next, editor.document.lineCount - 1), 0);
            const position = target.with({ character: editor.document.lineAt(target.line).firstNonWhitespaceCharacterIndex });
            editor.selection = new vscode.Selection(position, position);
            editor.revealRange(new vscode.Range(position, position));
        }
        await this.runPython(code);
    }

    /**
     * Runs Python code in the Python session the Console last used, starting one if there
     * is none: the editor's Ctrl+Enter, and code other extensions pass
     * (krarkode.runPythonSelection with a string: Quarto's Python cells in Atelier).
     */
    private async runPython(code: string): Promise<void> {
        code = dedent(code);
        if (code.trim() === '') {
            return;
        }
        let entry = await sessionRegistry.getSessionInLanguage('python');
        if (!entry) {
            await this.createSession(undefined, undefined, 'editor', undefined, { language: 'python' });
            entry = await sessionRegistry.getSessionInLanguage('python');
            if (!entry) {
                return;
            }
        }
        if ((await this.runInConsole(entry, code)) !== 'done') {
            void vscode.window.showWarningMessage('Python sessions run in the Console panel: set krarkode.ark.console.ui to "panel".');
            return;
        }
        await sessionRegistry.updateSessionAttachmentValidated(entry.name, new Date().toISOString());
    }

    /** Stops the session and starts a new one with the same name and R; the console stays. */
    private async restartSession(name: string): Promise<void> {
        const entry = (await sessionRegistry.loadRegistryValidated()).find((e) => e.name === name);
        const rBinary = entry?.rBinaryPath ?? this.rBinaryOf.get(name);
        const label = entry?.label ?? this.labelOf.get(name);
        const kernel = entry
            ? { language: sessionRegistry.languageOf(entry), pythonPath: entry.pythonPath }
            : (this.kernelOf.get(name) ?? {});
        this.consoleView?.restarting(name);
        if (entry) {
            await this.stopSessionEntry(entry, { keepConsole: true, quiet: true });
        }
        await this.createSession(name, rBinary, 'console', label, kernel);
    }

    /** Renames what a session is called (its label); its id, folder and workspace stay. */
    async renameSession(name?: string): Promise<void> {
        const registry = await sessionRegistry.loadRegistryValidated();
        const entry = registry.find((e) => e.name === (name ?? this.activeEntryName));
        if (!entry) {
            void vscode.window.showInformationMessage('No Ark session to rename.');
            return;
        }
        const current = sessionRegistry.displayName(entry);
        const label = await vscode.window.showInputBox({
            prompt: `Rename the R session "${current}"`,
            value: current,
            valueSelection: [0, current.length],
            ignoreFocusOut: true,
            validateInput: (value) => (value.trim() === '' ? 'A name is needed.' : undefined),
        });
        if (label === undefined) {
            return;
        }
        const updated = await sessionRegistry.setSessionLabelValidated(entry.name, label);
        if (updated) {
            this.labelOf.set(entry.name, updated.label);
            if (this.activeEntryName === entry.name) {
                this.updateStatusBar(updated);
                this.updateStatusQuickPick();
            }
            await this.consoleView?.refresh();
        }
    }

    /**
     * Starts a session. Without a name it gets the next free default ("R", "R-2", ...):
     * nobody has to name a session, and Rename changes what it is called.
     */
    private async createSession(
        name?: string,
        rBinary?: string,
        focus: 'console' | 'editor' = 'console',
        label?: string,
        kernel: { language?: sessionRegistry.SessionLanguage; pythonPath?: string } = {},
    ): Promise<void> {
        const language = kernel.language ?? 'r';
        const nameInput =
            name ??
            sessionRegistry.nextDefaultName(
                (await sessionRegistry.loadRegistryValidated()).map((e) => e.name),
                language === 'python' ? 'Python' : 'R',
            );

        const sessionName = normalizeSessionName(nameInput);

        let selectedRBinary: string | undefined;
        let pythonPath: string | undefined;
        if (language === 'python') {
            pythonPath = kernel.pythonPath ?? (await this.selectPython());
            if (!pythonPath) {
                return;
            }
            this.outputChannel.appendLine(`Python selected: ${pythonPath} for session "${sessionName}"`);
        } else {
            // Collect R binary candidates and let user choose
            selectedRBinary = rBinary ?? (await this.selectRBinary());
            if (!selectedRBinary) {
                return;
            }
            this.outputChannel.appendLine(`R binary selected: ${selectedRBinary} for session "${sessionName}"`);
        }

        const sessionsDir = sessionRegistry.getSessionsDir();
        const sessionDir = path.join(sessionsDir, sessionName);
        if (fs.existsSync(sessionDir)) {
            const existing = await sessionRegistry.findSessionValidated(sessionName);
            if (existing) {
                // Session is live — offer to attach
                const choice = await vscode.window.showWarningMessage(
                    `Session "${sessionName}" already exists. Attach instead?`,
                    'Attach',
                    'Cancel',
                );
                if (choice === 'Attach') {
                    await this.openConsoleForEntry(existing);
                }
                return;
            }
            // Stale directory without registry entry — clean up and proceed
            this.outputChannel.appendLine(`Removing stale session directory for "${sessionName}".`);
            fs.rmSync(sessionDir, { recursive: true, force: true });
        }
        fs.mkdirSync(sessionDir, { recursive: true });

        await vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title: `Starting ${language === 'python' ? 'Python' : 'R'} session "${sessionName}"…`,
                cancellable: false,
            },
            async (progress) => {
                const connectionFile = path.join(sessionDir, 'connection.json');
                await this.writeConnectionFile(connectionFile);

                const announceFile = path.join(sessionDir, 'announce.json');
                let startupFile: string;
                let kernelCommand: string;
                if (pythonPath) {
                    startupFile = path.join(sessionDir, 'startup.py');
                    fs.writeFileSync(
                        startupFile,
                        pythonStartupScript(
                            sessionName,
                            announceFile,
                            vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
                            this.pythonModuleDir,
                        ),
                    );
                    kernelCommand = `ARK_CONNECTION_FILE=${shellEscape(connectionFile)} ${pythonKernelCommand(pythonPath, connectionFile, startupFile)}`;
                } else {
                    startupFile = this.resolveStartupFile(sessionName, sessionsDir);
                    this.writeStartupFile(startupFile, sessionName, announceFile);
                    kernelCommand = await this.buildKernelCommand(connectionFile, startupFile, selectedRBinary);
                }

                progress.report({ message: 'Setting up tmux session…' });
                const ensured = await this.ensureTmuxSession();
                if (!ensured) {
                    return;
                }
                const tmuxSessionName = ensured.name;

                progress.report({ message: `Starting the ${pythonPath ? 'Python' : 'R'} kernel…` });
                const windowName = await this.createKernelWindow(ensured, sessionName, kernelCommand);
                if (!windowName) {
                    return;
                }
                const tmuxWindowName = windowName;

                this.rBinaryOf.set(sessionName, selectedRBinary);
                this.labelOf.set(sessionName, label);
                this.kernelOf.set(sessionName, { language, pythonPath });
                const entry: ArkSessionEntry = {
                    name: sessionName,
                    mode: 'tmux',
                    connectionFilePath: connectionFile,
                    tmuxSessionName,
                    tmuxWindowName,
                    ...(selectedRBinary ? { rBinaryPath: selectedRBinary } : {}),
                    ...(pythonPath ? { language: 'python' as const, pythonPath } : {}),
                    ...(label ? { label } : {}),
                    createdAt: nowIso(),
                    lastAttachedAt: nowIso(),
                };

                progress.report({ message: 'Waiting for kernel announce…' });
                // Try to get PID from startup announce
                const payload = await this.waitForAnnounce(announceFile, 5000);
                if (payload?.pid) {
                    entry.pid = payload.pid;
                }

                progress.report({ message: 'Connecting…' });
                await sessionRegistry.upsertSessionValidated(entry);
                await this.revealSessionViews();
                await this.openConsoleForEntry(entry);
                if (focus === 'editor' && vscode.window.activeTextEditor) {
                    await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
                }

                // Show "Starting" instead of "Unknown" while sidecar connects
                this.kernelStatus = 'starting';
                this.updateStatusBar(entry);

                // If PID wasn't captured during initial announce wait, watch for it via inotify
                if (!entry.pid) {
                    this.watchForAnnouncePid(entry, announceFile);
                }
            },
        );
    }

    /**
     * The Python for a new session (the project's, as the Python extension sees it),
     * with ipykernel: offers to install it into that environment when it's missing.
     */
    private async selectPython(): Promise<string | undefined> {
        const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        const python = await findPythonInterpreter(folder);
        if (!python) {
            void vscode.window.showErrorMessage('No Python found. Select an interpreter with "Python: Select Interpreter".');
            return undefined;
        }
        if (await hasIpykernel(python)) {
            return python;
        }
        const install = 'Install ipykernel';
        const choice = await vscode.window.showInformationMessage(
            `A Python session needs ipykernel, which ${python} doesn't have. Install it into that environment?`,
            install,
        );
        if (choice !== install) {
            return undefined;
        }
        const error = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: `Installing ipykernel for ${python}…` },
            () => installIpykernel(python),
        );
        if (error !== undefined) {
            void vscode.window.showErrorMessage(`Installing ipykernel failed: ${error}`);
            return undefined;
        }
        return python;
    }

    /**
     * Collect R binary candidates and present a QuickPick if multiple are available.
     * Returns the selected R binary path, or undefined if cancelled / none found.
     */
    /** The file keeping this project's R (workspace storage: on the server, not in the browser). */
    private chosenRFile(): string {
        const ctx = getExtensionContext();
        return path.join((ctx.storageUri ?? ctx.globalStorageUri).fsPath, 'r-version.json');
    }

    private chosenR(): string | undefined {
        try {
            const v = (JSON.parse(fs.readFileSync(this.chosenRFile(), 'utf8')) as { rBinaryPath?: unknown }).rBinaryPath;
            return typeof v === 'string' ? v : undefined;
        } catch {
            return undefined;
        }
    }

    private setChosenR(rBinaryPath: string): void {
        try {
            fs.mkdirSync(path.dirname(this.chosenRFile()), { recursive: true });
            fs.writeFileSync(this.chosenRFile(), JSON.stringify({ rBinaryPath }));
        } catch (err) {
            this.outputChannel.appendLine(`Could not keep the chosen R: ${(err as Error).message}`);
        }
    }

    private projectRenvVersion(): string | undefined {
        const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        return folder ? renvRVersion(folder) : undefined;
    }

    /**
     * The R a new session starts, without asking (as Positron starts its preferred R):
     * the one chosen for this project (R: Select R Version), else the version the
     * project's renv.lock records if it is installed, else the setting, pixi or PATH.
     */
    private async selectRBinary(quiet = false): Promise<string | undefined> {
        const candidates = await collectRBinaryCandidates();
        if (candidates.length === 0) {
            void vscode.window.showErrorMessage(
                'No R binary found. Configure krarkode.r.binaryPath, add pixi.toml with R, or ensure R is in PATH.',
            );
            return undefined;
        }
        const installs = candidates.flatMap((c) => (c.rHome ? [{ rBinaryPath: c.rBinaryPath, rHome: c.rHome, version: c.version }] : []));
        const renv = this.projectRenvVersion();
        const preferred = preferredInstall(installs, this.chosenR(), renv);
        if (!preferred) {
            return candidates[0].rBinaryPath;
        }
        const version = preferred.install.version ?? '';
        if (!quiet && renv && !this.toldRenv && preferred.why !== 'chosen') {
            this.toldRenv = true;
            if (preferred.why === 'renv') {
                void vscode.window.showInformationMessage(`Starting R ${version}, the version this project's renv.lock records.`);
            } else if (version !== renv) {
                void vscode.window.showWarningMessage(
                    `This project's renv.lock records R ${renv}, which isn't installed here; starting R ${version}. "R: Select R Version" picks another.`,
                );
            }
        }
        this.outputChannel.appendLine(`R for a new session: ${preferred.install.rBinaryPath} (R ${version}, ${preferred.why})`);
        return preferred.install.rBinaryPath;
    }

    /** The R versions as quick-pick items: which is running, chosen, or in renv.lock. */
    async rVersionItems(): Promise<Array<vscode.QuickPickItem & { rBinaryPath: string }>> {
        const candidates = await collectRBinaryCandidates();
        const running = (await sessionRegistry.getActiveRSessionValidated())?.rBinaryPath;
        const runningHome = running ? describeInstall(running)?.rHome : undefined;
        const chosen = this.chosenR();
        const renv = this.projectRenvVersion();
        return candidates.map((c) => {
            const notes: string[] = [];
            if (c.rHome && c.rHome === runningHome) {
                notes.push('running');
            }
            if (c.rBinaryPath === chosen) {
                notes.push("this project's");
            }
            if (renv && c.version === renv) {
                notes.push('renv.lock');
            }
            return { label: c.label, description: notes.join(', '), detail: c.detail, rBinaryPath: c.rBinaryPath };
        });
    }

    /**
     * Picks the R this project uses from now on, and starts a session with it (unless
     * the active R session already runs it), as Positron's interpreter picker does.
     */
    async selectRVersion(): Promise<void> {
        const items = await this.rVersionItems();
        if (items.length === 0) {
            void vscode.window.showErrorMessage('No R found.');
            return;
        }
        const pick = await vscode.window.showQuickPick(items, {
            placeHolder: 'R for this project: new sessions start it',
            matchOnDetail: true,
        });
        if (!pick) {
            return;
        }
        this.setChosenR(pick.rBinaryPath);
        void this.updateRVersionItem();
        const active = await sessionRegistry.getActiveRSessionValidated();
        const same = active?.rBinaryPath && describeInstall(active.rBinaryPath)?.rHome === describeInstall(pick.rBinaryPath)?.rHome;
        if (!same) {
            await this.createSession(undefined, pick.rBinaryPath, 'console');
        }
    }

    /** The R version item: shown with R files and R sessions. */
    private async updateRVersionItem(): Promise<void> {
        const lang = vscode.window.activeTextEditor?.document.languageId;
        const active = await sessionRegistry.getActiveRSessionValidated();
        const rEditor = lang === 'r' || lang === 'rmd' || lang === 'quarto';
        if (!rEditor && !active) {
            this.rVersionItem.hide();
            return;
        }
        const rBinary = active?.rBinaryPath ?? (await this.selectRBinary(true));
        const version = rBinary ? describeInstall(rBinary)?.version : undefined;
        if (!version) {
            this.rVersionItem.hide();
            return;
        }
        this.rVersionItem.text = `R ${version}`;
        this.rVersionItem.tooltip = `${active ? `The active session runs R ${version}` : `New sessions start R ${version}`} (${rBinary}). Click to pick another R.`;
        this.rVersionItem.show();
    }

    private async attachSession(): Promise<void> {
        const terminal = this.getActiveTerminal();
        if (!terminal) {
            void vscode.window.showWarningMessage('Please open a Jupyter console connected to Ark in the current terminal first.');
            return;
        }

        const sessionsDir = sessionRegistry.getSessionsDir();
        const announceFile = path.join(sessionsDir, `announce-${Date.now()}.json`);
        const announceScript = path.join(sessionsDir, `announce-${Date.now()}.R`);
        this.writeAnnounceScript(announceScript, announceFile);
        terminal.sendText(`source(${rStringLiteral(announceScript)})`, true);

        try {
            const timeoutMs = 15000;
            const payload = await this.waitForAnnounce(announceFile, timeoutMs);
            if (!payload?.connectionFilePath) {
                void vscode.window.showErrorMessage(
                    'Failed to get Ark connection file from the current console. Please verify ARK_CONNECTION_FILE is set.',
                );
                return;
            }

            const connectionFile = payload.connectionFilePath.trim();
            if (!connectionFile) {
                void vscode.window.showErrorMessage('The current console returned an empty connection file.');
                return;
            }

            const derivedName = normalizeSessionName(path.basename(path.dirname(connectionFile)) || 'ark');
            const sessionName = payload.sessionName?.trim() || derivedName;
            const registry = await sessionRegistry.loadRegistryValidated();
            const existing = registry.find(
                (entry) => entry.connectionFilePath === connectionFile || entry.name === sessionName,
            );

            await sessionRegistry.upsertSessionValidated({
                name: sessionName,
                mode: existing?.mode ?? 'tmux',
                connectionFilePath: connectionFile,
                tmuxSessionName: existing?.tmuxSessionName,
                tmuxWindowName: existing?.tmuxWindowName,
                pid: payload.pid,
                createdAt: existing?.createdAt ?? nowIso(),
                lastAttachedAt: nowIso(),
            });

            const activeSession = await sessionRegistry.findSessionValidated(sessionName);
            this.setActiveSession(activeSession);
        } finally {
            if (fs.existsSync(announceFile)) {
                fs.unlinkSync(announceFile);
            }
        }
    }

    private async stopSession(): Promise<void> {
        const registry = await sessionRegistry.loadRegistryValidated();
        this.syncAfterValidation(registry);
        if (registry.length === 0) {
            void vscode.window.showInformationMessage('No Ark sessions found.');
            return;
        }
        const selected = await vscode.window.showQuickPick(
            registry.map((entry) => ({ label: sessionRegistry.displayName(entry), name: entry.name, description: entry.tmuxSessionName ?? entry.mode })),
            { placeHolder: 'Select an Ark session to stop' },
        );
        if (!selected) {
            return;
        }

        const entry = registry.find((item) => item.name === selected.name);
        if (!entry) {
            return;
        }
        await this.stopSessionEntry(entry);
    }

    private async interruptSession(): Promise<void> {
        const registry = await sessionRegistry.loadRegistryValidated();
        this.syncAfterValidation(registry);
        if (registry.length === 0) {
            void vscode.window.showInformationMessage('No Ark sessions found.');
            return;
        }

        const selected = await vscode.window.showQuickPick(
            registry.map((entry) => ({
                label: sessionRegistry.displayName(entry), name: entry.name,
                description: entry.tmuxSessionName ?? entry.mode,
                detail: entry.pid ? `PID: ${entry.pid}` : 'PID: unknown',
            })),
            { placeHolder: 'Select an Ark session to interrupt' },
        );
        if (!selected) {
            return;
        }

        const entry = registry.find((item) => item.name === selected.name);
        if (!entry) {
            return;
        }
        await this.interruptSessionEntry(entry);
    }

    private async interruptActiveSession(): Promise<void> {
        const entry = await sessionRegistry.getActiveSessionValidated();
        if (!entry) {
            void vscode.window.showWarningMessage('No active Ark session to interrupt.');
            return;
        }

        await this.interruptSessionEntry(entry);
    }

    private async stopActiveSession(): Promise<void> {
        const entry = await sessionRegistry.getActiveSessionValidated();
        if (!entry) {
            void vscode.window.showWarningMessage('No active Ark session to stop.');
            return;
        }

        await this.stopSessionEntry(entry);
    }

    private async switchSession(): Promise<void> {
        const registry = await sessionRegistry.loadRegistryValidated();
        this.syncAfterValidation(registry);
        if (registry.length === 0) {
            void vscode.window.showInformationMessage('No Ark sessions found.');
            return;
        }

        const selected = await vscode.window.showQuickPick(
            registry.map((entry) => ({
                label: sessionRegistry.displayName(entry), name: entry.name,
                description: entry.tmuxSessionName ?? entry.mode,
                detail: entry.connectionFilePath,
            })),
            { placeHolder: 'Select an Ark session to activate' },
        );
        if (!selected) {
            return;
        }

        const entry = registry.find((item) => item.name === selected.name);
        if (!entry) {
            return;
        }

        await sessionRegistry.updateSessionAttachmentValidated(entry.name, nowIso());
        this.setActiveSession(entry);
        this.outputChannel.appendLine(`Switched active Ark session to ${entry.name}.`);
    }

    /**
     * Try to recover PID for a session from announce file or tmux pane.
     * Updates the registry if a PID is found.
     */
    private async refreshSessionPid(entry: ArkSessionEntry): Promise<number | undefined> {
        // Try announce file first
        const sessionsDir = sessionRegistry.getSessionsDir();
        const announceFile = path.join(sessionsDir, entry.name, 'announce.json');
        if (fs.existsSync(announceFile)) {
            try {
                const content = fs.readFileSync(announceFile, 'utf8');
                const payload = JSON.parse(content) as ArkAnnouncePayload;
                if (payload.pid) {
                    this.outputChannel.appendLine(`Recovered PID ${payload.pid} for session ${entry.name} from announce file.`);
                    entry.pid = payload.pid;
                    await sessionRegistry.upsertSessionValidated(entry);
                    return payload.pid;
                }
            } catch {
                // Fall through to tmux fallback
            }
        }

        // Fallback: get PID from tmux pane
        if (entry.mode === 'tmux' && entry.tmuxSessionName && entry.tmuxWindowName) {
            const pid = await tmuxUtil.getTmuxPanePid(entry.tmuxSessionName, entry.tmuxWindowName);
            if (pid) {
                this.outputChannel.appendLine(`Recovered PID ${pid} for session ${entry.name} from tmux pane.`);
                entry.pid = pid;
                await sessionRegistry.upsertSessionValidated(entry);
                return pid;
            }
        }

        return undefined;
    }

    /**
     * Watch for the announce file to appear via inotify (fs.watch),
     * then recover PID and update the status bar.
     * Falls back to tmux pane PID if announce file never appears.
     */
    private watchForAnnouncePid(entry: ArkSessionEntry, announceFile: string, timeoutMs = 30_000): void {
        const sessionDir = path.dirname(announceFile);
        const fileName = path.basename(announceFile);

        // Ensure directory exists before watching (fs.watch requires it)
        fs.mkdirSync(sessionDir, { recursive: true });

        let resolved = false;

        const cleanup = () => {
            if (resolved) {
                return;
            }
            resolved = true;
            watcher.close();
            clearTimeout(timer);
        };

        const onFileDetected = async () => {
            if (resolved) {
                return;
            }
            cleanup();
            const pid = await this.refreshSessionPid(entry);
            if (pid && sessionRegistry.getActiveSessionName() === entry.name) {
                this.outputChannel.appendLine(`Announce watcher: recovered PID ${pid} for session ${entry.name}.`);
                this.updateStatusBar(entry);
                this.updateStatusQuickPick();
            }
        };

        const watcher = fs.watch(sessionDir, (_eventType, filename) => {
            if (filename === fileName) {
                void onFileDetected();
            }
        });

        watcher.on('error', (err) => {
            this.outputChannel.appendLine(`Announce watcher error for ${entry.name}: ${String(err)}`);
            cleanup();
        });

        // Timeout: stop watching and try tmux fallback
        const timer = setTimeout(() => {
            if (resolved) {
                return;
            }
            this.outputChannel.appendLine(`Announce watcher timed out for ${entry.name}, trying tmux fallback.`);
            cleanup();
            void this.refreshSessionPid(entry).then((pid) => {
                if (pid && sessionRegistry.getActiveSessionName() === entry.name) {
                    this.updateStatusBar(entry);
                    this.updateStatusQuickPick();
                }
            });
        }, timeoutMs);

        // Edge case: file may have appeared between waitForAnnounce timeout and watcher setup
        if (fs.existsSync(announceFile)) {
            void onFileDetected();
        }
    }

    private async interruptSessionEntry(entry: ArkSessionEntry): Promise<void> {
        if (!entry.pid) {
            this.outputChannel.appendLine(`PID missing for session ${entry.name}, attempting recovery...`);
            const recovered = await this.refreshSessionPid(entry);
            if (!recovered) {
                getLogger().log(
                    'runtime',
                    LogCategory.Session,
                    'warn',
                    `Interrupt requested for ${entry.name}, but PID is missing and recovery failed.`,
                );
                void vscode.window.showWarningMessage(`Ark session "${entry.name}" does not have a PID to interrupt.`);
                return;
            }
        }

        const pid = entry.pid!;
        this.outputChannel.appendLine(`Sending SIGINT to Ark session ${entry.name} (PID ${pid}).`);
        try {
            process.kill(pid, 'SIGINT');
            this.outputChannel.appendLine(`SIGINT delivered to Ark session ${entry.name}.`);
            void vscode.window.showInformationMessage(`Sent Ctrl+C to Ark session "${entry.name}".`);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            getLogger().log(
                'runtime',
                LogCategory.Session,
                'error',
                `Failed to interrupt Ark session ${entry.name}: ${message}`,
            );
            void vscode.window.showErrorMessage(`Failed to interrupt Ark session "${entry.name}": ${message}`);
        }
    }

    private async stopSessionEntry(
        entry: ArkSessionEntry,
        options: { keepConsole?: boolean; quiet?: boolean } = {},
    ): Promise<void> {
        // Notify listeners before killing the kernel so they can suppress
        // "connection closed unexpectedly" warnings from the LSP client.
        this.onBeforeSessionStop?.();

        if (entry.mode === 'tmux') {
            if (entry.tmuxSessionName && entry.tmuxWindowName) {
                await tmuxUtil.killTmuxWindow(entry.tmuxSessionName, entry.tmuxWindowName);
            } else {
                void vscode.window.showWarningMessage('Missing tmux window info. Cannot stop the Ark kernel.');
            }
        }

        try {
            const sessionsDir = sessionRegistry.getSessionsDir();
            const sessionDir = path.join(sessionsDir, entry.name);
            if (fs.existsSync(sessionDir)) {
                fs.rmSync(sessionDir, { recursive: true, force: true });
            }
        } catch (err) {
            getLogger().log('runtime', LogCategory.Session, 'error', `Failed to remove session directory: ${err}`);
        }

        const registry = await sessionRegistry.loadRegistryValidated();
        const nextRegistry = registry.filter((item) => item.name !== entry.name);
        sessionRegistry.saveRegistry(nextRegistry);

        let nextActive: ArkSessionEntry | undefined;
        if (sessionRegistry.getActiveSessionName() !== entry.name) {
            nextActive = await sessionRegistry.getActiveSessionValidated();
        }
        if (!options.keepConsole) {
            this.consoleView?.forget(entry.name);
        }
        this.setActiveSession(nextActive);

        if (!options.quiet) {
            void vscode.window.showInformationMessage(`Stopped Ark session "${entry.name}".`);
        }
    }

    /** Where consoles pass on the kernel's front-end requests (uiRpcServer.ts). */
    setUiRpcSocket(socketPath: Promise<string | undefined>): void {
        this.uiRpcSocket = socketPath;
    }

    /** Shows the active session's console (the kernel's "focus console" command). */
    async focusActiveConsole(): Promise<void> {
        if (this.usePanelConsole()) {
            await this.consoleView!.reveal(true);
            return;
        }
        const name = sessionRegistry.getActiveSessionName();
        const terminal = vscode.window.terminals.find((t) => t.name === `Ark Console: ${name}` && t.exitStatus === undefined);
        terminal?.show(false);
    }

    private async openConsoleForEntry(entry: ArkSessionEntry): Promise<void> {
        if (this.usePanelConsole()) {
            await sessionRegistry.updateSessionAttachmentValidated(entry.name, nowIso());
            this.setActiveSession(entry);
            await this.consoleView!.attach(entry.name);
            return;
        }
        // A console terminal of its own: the active terminal could be the user's shell,
        // or a program running in it.
        const terminal = vscode.window.createTerminal({ name: `Ark Console: ${entry.name}` });
        const consoleTemplate = this.getConsoleCommandTemplate();
        const sidecarPath = util.resolveSidecarPath();
        let command = renderTemplate(consoleTemplate, { sidecarPath, connectionFile: entry.connectionFilePath });
        if (entry.rBinaryPath) {
            command += ` --r-binary-path ${shellEscape(entry.rBinaryPath)}`;
        }
        const uiRpcSocket = await this.uiRpcSocket;
        if (uiRpcSocket) {
            command += ` --ui-rpc-socket ${shellEscape(uiRpcSocket)}`;
        }
        const sidecarRustLog = formatSidecarRustLog(getArkLogLevel());
        if (sidecarRustLog) {
            command = `RUST_LOG="\${RUST_LOG:+\${RUST_LOG},}${sidecarRustLog}" ${command}`;
        }
        terminal.sendText(command, true);
        terminal.show(true);
        await sessionRegistry.updateSessionAttachmentValidated(entry.name, nowIso());
        this.setActiveSession(entry);
    }

    private resolveStartupFile(name: string, sessionsDir: string): string {
        const template = this.getStartupFileTemplate();
        return renderTemplate(template, { name, sessionsDir });
    }

    private writeStartupFile(startupFile: string, sessionName: string, announceFile: string): void {
        fs.mkdirSync(path.dirname(startupFile), { recursive: true });
        fs.writeFileSync(startupFile, buildArkStartupScript(sessionName, announceFile));
    }

    private writeAnnounceScript(scriptPath: string, announceFile: string): void {
        fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
        fs.writeFileSync(scriptPath, buildArkAttachScript(scriptPath, announceFile));
    }

    private async waitForAnnounce(announceFile: string, timeoutMs: number): Promise<ArkAnnouncePayload | undefined> {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            if (fs.existsSync(announceFile)) {
                try {
                    const content = await fs.promises.readFile(announceFile, 'utf8');
                    return JSON.parse(content) as ArkAnnouncePayload;
                } catch (err) {
                    getLogger().log('runtime', LogCategory.Session, 'warn', `Failed to read announce file: ${String(err)}`);
                    return undefined;
                }
            }
            await util.delay(100);
        }
        return undefined;
    }

    private async ensureTmuxSession(): Promise<{ name: string; created: boolean } | undefined> {
        const tmuxPath = tmuxUtil.getTmuxPath();
        const tmuxSessionName = tmuxUtil.getTmuxSessionName();
        const exists = await tmuxUtil.tmuxHasSession(tmuxSessionName);
        if (exists) {
            return { name: tmuxSessionName, created: false };
        }
        const createResult = await tmuxUtil.runTmux(tmuxPath, ['new-session', '-d', '-s', tmuxSessionName]);
        if (createResult.status !== 0) {
            const message =
                createResult.stderr || createResult.stdout || createResult.error?.message || 'Unknown error';
            void vscode.window.showErrorMessage(`Failed to create tmux session: ${message}`);
            return undefined;
        }
        return { name: tmuxSessionName, created: true };
    }

    private async createKernelWindow(
        tmuxSession: { name: string; created: boolean },
        name: string,
        kernelCommandWithEnv: string,
    ): Promise<string | undefined> {
        const tmuxPath = tmuxUtil.getTmuxPath();
        const tmuxSessionName = tmuxSession.name;
        const windowName = this.getTmuxWindowName(name);
        const windows = await tmuxUtil.listTmuxWindows(tmuxSessionName);
        if (windows.includes(windowName)) {
            void vscode.window.showWarningMessage(`tmux window "${windowName}" already exists. Please use Attach to bind first.`);
            return undefined;
        }

        const manageKernel = this.getManageKernel();
        if (tmuxSession.created) {
            const baseTarget = await tmuxUtil.getFirstTmuxWindowTarget(tmuxSessionName);
            if (!baseTarget) {
                void vscode.window.showWarningMessage('Failed to find the initial tmux window.');
                return undefined;
            }
            if (!manageKernel) {
                const result = await tmuxUtil.runTmux(tmuxPath, ['rename-window', '-t', baseTarget, windowName]);
                if (result.status !== 0) {
                    const message = result.stderr || result.stdout || result.error?.message || 'Unknown error';
                    void vscode.window.showWarningMessage(`Failed to rename tmux window: ${message}`);
                    return undefined;
                }
                void vscode.window.showWarningMessage('ark.tmux.manageKernel=false: Please start the Ark kernel manually in this window.');
                return windowName;
            }
            const result = await tmuxUtil.runTmux(tmuxPath, [
                'respawn-window',
                '-k',
                '-t',
                baseTarget,
                'sh',
                '-lc',
                kernelCommandWithEnv,
            ]);
            if (result.status !== 0) {
                const message = result.stderr || result.stdout || result.error?.message || 'Unknown error';
                void vscode.window.showWarningMessage(`Failed to start Ark in tmux window: ${message}`);
                return undefined;
            }
            await tmuxUtil.renameTmuxWindow(baseTarget, windowName);
            return windowName;
        }

        if (!manageKernel) {
            const result = await tmuxUtil.runTmux(tmuxPath, ['new-window', '-t', tmuxSessionName, '-n', windowName]);
            if (result.status !== 0) {
                const message = result.stderr || result.stdout || result.error?.message || 'Unknown error';
                void vscode.window.showWarningMessage(`Failed to create tmux window: ${message}`);
                return undefined;
            }
            void vscode.window.showWarningMessage('ark.tmux.manageKernel=false: Please start the Ark kernel manually in this window.');
            return windowName;
        }
        const createResult = await tmuxUtil.runTmux(tmuxPath, [
            'new-window',
            '-t',
            tmuxSessionName,
            '-n',
            windowName,
            'sh',
            '-lc',
            kernelCommandWithEnv,
        ]);
        if (createResult.status !== 0) {
            const message =
                createResult.stderr || createResult.stdout || createResult.error?.message || 'Unknown error';
            void vscode.window.showErrorMessage(`Failed to create tmux window: ${message}`);
            return undefined;
        }

        return windowName;
    }


    private async writeConnectionFile(connectionFile: string): Promise<void> {
        const ipAddress = '127.0.0.1';
        const ports = await this.allocatePorts(ipAddress, 5);
        const payload = {
            shell_port: ports[0],
            iopub_port: ports[1],
            stdin_port: ports[2],
            control_port: ports[3],
            hb_port: ports[4],
            ip: ipAddress,
            key: '',
            transport: 'tcp',
            signature_scheme: DEFAULT_SIGNATURE_SCHEME,
        };
        fs.writeFileSync(connectionFile, JSON.stringify(payload, null, 2));
    }

    private async buildKernelCommand(connectionFile: string, startupFile: string, rBinaryPath?: string): Promise<string> {
        const arkPath = this.getArkPath();
        const kernelTemplate = this.getKernelCommandTemplate();
        const kernelCommand = renderShellTemplate(kernelTemplate, {
            arkPath,
            connectionFile,
            startupFile,
        });

        // Ark logs to stderr, which R's console output carries: to a file in the
        // session's folder instead, as Positron does (unless the template says where).
        let command = kernelCommand;
        if (!/(^|\s)--log(\s|=)/.test(kernelTemplate)) {
            command += ` --log ${shellEscape(path.join(path.dirname(connectionFile), 'ark.log'))}`;
        }

        const envParts: string[] = [`ARK_CONNECTION_FILE=${shellEscape(connectionFile)}`];

        const arkLogLevel = getArkLogLevel();
        const rustLog = formatArkRustLog(arkLogLevel);
        if (rustLog) {
            // Use shell parameter expansion to merge with login shell's RUST_LOG
            // rather than replacing it entirely. This preserves base-level and
            // other crate directives the user may have configured.
            envParts.push(`RUST_LOG="\${RUST_LOG:+\${RUST_LOG},}${rustLog}"`);
            this.outputChannel.appendLine(`Ark backend log level set to ${arkLogLevel}.`);
        }

        const rHome = await this.resolveRHome(rBinaryPath);
        if (rHome) {
            envParts.push(`R_HOME=${shellEscape(rHome)}`);
        }

        return `${envParts.join(' ')} ${command}`;
    }

    private async resolveRHome(rBinaryPath?: string): Promise<string | undefined> {
        const rPath = rBinaryPath ?? await getRBinaryPath();
        if (!rPath) {
            return undefined;
        }

        this.outputChannel.appendLine(`Resolving R_HOME from: ${rPath}`);
        const result = await util.spawnAsync(rPath, ['RHOME'], { env: process.env });
        const lines = (result.stdout || '')
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line.length > 0);
        if (lines.length > 0) {
            return lines[lines.length - 1];
        }

        return path.resolve(path.dirname(rPath), '..');
    }



    private async allocatePorts(host: string, count: number): Promise<number[]> {
        const ports: number[] = [];
        for (let i = 0; i < count; i += 1) {
            ports.push(await this.getAvailablePort(host));
        }
        return ports;
    }

    private async getAvailablePort(host: string): Promise<number> {
        return await new Promise((resolve, reject) => {
            const server = net.createServer();
            server.once('error', (err) => {
                reject(err);
            });
            server.listen(0, host, () => {
                const address = server.address();
                if (!address || typeof address === 'string') {
                    server.close(() => reject(new Error('Failed to allocate port.')));
                    return;
                }
                const port = address.port;
                server.close(() => resolve(port));
            });
        });
    }
}
