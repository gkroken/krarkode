// The Console view: a panel tab next to the Terminal, like Positron's console. Each
// Ark session gets a sidecar in repl mode (replClient.ts) and a transcript
// (consoleSession.ts); the webview (src/html/console) shows the active one.

import * as vscode from 'vscode';
import type { FromView, ToView, TranscriptItem, TranscriptOp } from '../html/console/protocol';
import { defaultPairSettings, type PairSettings } from '../html/console/pairs';
import { defaultSessionName } from '../atelier';
import type { SessionLanguage } from '../ark/sessionRegistry';
import { getNonce } from '../util';
import { ConsoleSession } from './consoleSession';
import { ReplClient, spawnRepl, type CodeLocation } from './replClient';

/** What the Console needs from the session manager. */
export interface ConsoleHost {
    /** Live sessions: their names (ids) and what they are called. */
    sessions(): Promise<Array<{ id: string; label: string; language: SessionLanguage }>>;
    rename(name: string): Promise<void>;
    connectionFile(name: string): Promise<string | undefined>;
    sidecarPath(): string;
    uiRpcSocket(): Promise<string | undefined>;
    sidecarEnv(): NodeJS.ProcessEnv;
    /** Makes `name` the active session (status bar, variables, where code runs). */
    activate(name: string): Promise<void>;
    /** The active session's name, if any. */
    activeName(): string | undefined;
    /** Starts a session in that language (R when not given). */
    newSession(language?: SessionLanguage, rBinary?: string): Promise<void>;
    /** The R versions a new session can start, labelled ("R 4.5.3", what is running). */
    rVersions(): Promise<Array<{ label: string; description?: string; detail?: string; rBinaryPath: string }>>;
    restart(name: string): Promise<void>;
    stop(name: string): Promise<void>;
    log(message: string): void;
}

const TRANSCRIPT_KEY = 'krarkode.console.transcript.';
const SAVE_DELAY_MS = 1000;

export class ConsoleView implements vscode.WebviewViewProvider, vscode.Disposable {
    public static readonly viewType = 'krarkodeConsole';
    private view: vscode.WebviewView | undefined;
    private viewReady = false;
    private readonly sessions = new Map<string, ConsoleSession>();
    private active: string | undefined;
    private names: string[] = [];
    private labels = new Map<string, string>();
    private languages = new Map<string, SessionLanguage>();
    private readonly saveTimers = new Map<string, NodeJS.Timeout>();
    private readonly clients = new Map<string, ReplClient>();
    private readonly connecting = new Map<string, Promise<void>>();
    private readonly disposables: vscode.Disposable[] = [];

    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly host: ConsoleHost,
    ) {}

    resolveWebviewView(webviewView: vscode.WebviewView): void {
        this.view = webviewView;
        this.viewReady = false;
        webviewView.webview.options = { enableScripts: true, localResourceRoots: [this.context.extensionUri] };
        webviewView.webview.html = this.html(webviewView.webview);
        this.disposables.push(
            webviewView.webview.onDidReceiveMessage((message: FromView) => void this.handle(message)),
            webviewView.onDidDispose(() => {
                this.view = undefined;
                this.viewReady = false;
            }),
            vscode.workspace.onDidChangeConfiguration((event) => {
                const keys = ['autoClosingBrackets', 'autoClosingQuotes', 'autoSurround', 'autoClosingDelete'];
                if (keys.some((key) => event.affectsConfiguration(`editor.${key}`))) {
                    this.sendState();
                }
            }),
        );
    }

    /** Shows the console for `name`, starting its console process if needed. */
    async attach(name: string, options: { reveal?: boolean; focus?: boolean } = {}): Promise<void> {
        const session = this.session(name);
        if (!session.isConnected) {
            // One connect at a time per session: attach can be called twice at once
            // (follow() from the session manager, and opening the console).
            let connecting = this.connecting.get(name);
            if (!connecting) {
                connecting = this.connect(session).finally(() => this.connecting.delete(name));
                this.connecting.set(name, connecting);
            }
            await connecting;
        }
        this.active = name;
        await this.refreshNames();
        this.sendTranscript();
        this.sendState();
        if (options.reveal !== false) {
            await this.reveal(options.focus ?? true);
        }
    }

    /** Shows the Console tab (the kernel's "focus console" request). */
    async reveal(focus = true): Promise<void> {
        await vscode.commands.executeCommand(`${ConsoleView.viewType}.focus`, { preserveFocus: !focus });
        if (focus) {
            this.post({ type: 'focusInput' });
        }
    }

    /** Runs code in `name`'s console, echoing it as input. */
    async execute(name: string, code: string, location?: CodeLocation): Promise<void> {
        if (this.active !== name || !this.session(name).isConnected) {
            await this.attach(name, { reveal: true, focus: false });
        } else if (!this.view?.visible) {
            await this.reveal(false);
        }
        this.session(name).execute(code, location);
    }

    /** The session is gone (stopped, or its kernel died): forget its console. */
    forget(name: string): void {
        const session = this.sessions.get(name);
        this.clients.delete(name);
        session?.detach();
        this.sessions.delete(name);
        void this.context.workspaceState.update(TRANSCRIPT_KEY + name, undefined);
        const wasActive = this.active === name;
        if (wasActive) {
            this.active = undefined;
        }
        void this.refreshNames().then(async () => {
            // Like Positron: shutting down the session shown moves to another one.
            const next = this.names.find((n) => n !== name);
            if (wasActive && !this.active && next) {
                await this.host.activate(next);
                await this.attach(next, { reveal: false });
                return;
            }
            this.sendTranscript();
            this.sendState();
        });
    }

    /**
     * The active session changed elsewhere (status bar, editor): follow it, if its
     * console is open or the Console shows no session (after a window reload).
     */
    async follow(name: string | undefined): Promise<void> {
        if (!name || name === this.active) {
            return;
        }
        if (this.sessions.has(name) || (!this.active && this.viewReady)) {
            await this.attach(name, { reveal: false });
        }
    }

    /**
     * After a window reload the sessions still run but the Console knows none: show
     * the active one, or the only one. Returns whether it attached.
     */
    private async adoptRunningSession(): Promise<boolean> {
        const active = this.host.activeName();
        const name = active && this.names.includes(active) ? active : this.names.length === 1 ? this.names[0] : undefined;
        if (!name) {
            return false;
        }
        if (name !== active) {
            await this.host.activate(name);
        }
        await this.attach(name, { reveal: false });
        return true;
    }

    private languageOf(name: string): SessionLanguage {
        return this.languages.get(name) ?? 'r';
    }

    /** Session names or labels changed: resend the picker. */
    async refresh(): Promise<void> {
        await this.refreshNames();
        this.sendState();
    }

    hasConsole(name: string): boolean {
        return this.sessions.get(name)?.isConnected ?? false;
    }

    private session(name: string): ConsoleSession {
        let session = this.sessions.get(name);
        if (!session) {
            const saved = this.context.workspaceState.get<TranscriptItem[]>(TRANSCRIPT_KEY + name) ?? [];
            const restored = saved.map((item) =>
                item.kind === 'prompt' && item.state === 'open' ? { ...item, state: 'cancelled' as const } : item,
            );
            session = new ConsoleSession(name, restored, {
                ops: (ops) => this.onOps(name, ops),
                reset: () => {
                    this.scheduleSave(name);
                    if (this.active === name) {
                        this.sendTranscript();
                    }
                },
                state: () => {
                    if (this.active === name) {
                        this.sendState();
                    }
                },
            });
            this.sessions.set(name, session);
        }
        return session;
    }

    private async connect(session: ConsoleSession): Promise<void> {
        const connectionFile = await this.host.connectionFile(session.name);
        if (!connectionFile) {
            session.info(`No connection file for session "${session.name}".`, 'error');
            return;
        }
        const name = session.name;
        // A session started a moment ago may not be in the picker's list yet.
        if (!this.languages.has(name)) {
            for (const s of await this.host.sessions()) {
                this.languages.set(s.id, s.language);
            }
        }
        const proc = spawnRepl(
            this.host.sidecarPath(),
            connectionFile,
            await this.host.uiRpcSocket(),
            this.languageOf(name),
            this.host.sidecarEnv(),
            (line) => this.host.log(`console[${name}] ${line}`),
        );
        const client: ReplClient = new ReplClient(
            proc,
            (event) => {
                // Only the session's current console process: not one a restart replaced.
                if (this.sessions.get(name) === session && this.clients.get(name) === client) {
                    session.handleEvent(event);
                }
            },
            (message) => this.host.log(message),
        );
        this.clients.set(name, client);
        session.attach(client);
    }

    /** A restart is stopping the session's kernel: let its console go quietly. */
    restarting(name: string): void {
        const session = this.sessions.get(name);
        if (!session) {
            return;
        }
        this.clients.delete(name);
        session.detach();
        session.info(`Restarting ${this.languageOf(name) === 'python' ? 'Python' : 'R'}…`, 'muted');
    }

    private onOps(name: string, ops: TranscriptOp[]): void {
        this.scheduleSave(name);
        if (this.active === name) {
            this.post({ type: 'ops', session: name, ops });
        }
    }

    private scheduleSave(name: string): void {
        if (this.saveTimers.has(name)) {
            return;
        }
        this.saveTimers.set(
            name,
            setTimeout(() => {
                this.saveTimers.delete(name);
                const session = this.sessions.get(name);
                if (session) {
                    void this.context.workspaceState.update(TRANSCRIPT_KEY + name, session.items);
                }
            }, SAVE_DELAY_MS),
        );
    }

    private async refreshNames(): Promise<void> {
        try {
            const sessions = await this.host.sessions();
            this.names = sessions.map((s) => s.id);
            this.labels = new Map(sessions.map((s) => [s.id, s.label]));
            for (const s of sessions) {
                this.languages.set(s.id, s.language);
            }
        } catch {
            // keep the last list
        }
    }

    private async handle(message: FromView): Promise<void> {
        const session = this.active ? this.sessions.get(this.active) : undefined;
        switch (message.type) {
            case 'ready':
                this.viewReady = true;
                await this.refreshNames();
                if (!this.active && (await this.adoptRunningSession())) {
                    break;
                }
                this.sendTranscript();
                this.sendState();
                break;
            case 'execute':
                if (!session) {
                    // No session yet: start one, then run (krarkode.createArkSession attaches it).
                    await vscode.commands.executeCommand('krarkode.createArkSession', defaultSessionName());
                    if (this.active) {
                        this.sessions.get(this.active)?.execute(message.code);
                    }
                    break;
                }
                if (!session.isConnected) {
                    await this.refreshNames();
                    if (this.names.includes(session.name)) {
                        await this.attach(session.name, { reveal: false });
                    } else {
                        // Its R is gone (q(), a crash): start it again, keeping the transcript.
                        await this.host.restart(session.name);
                    }
                }
                session.execute(message.code);
                break;
            case 'inputReply':
                session?.inputReply(message.value);
                break;
            case 'interrupt':
                session?.interrupt();
                break;
            case 'complete': {
                const client = this.active ? this.clients.get(this.active) : undefined;
                const items = client && !client.isClosed ? await client.complete(message.code, message.cursor) : [];
                this.post({ type: 'completions', id: message.id, items });
                break;
            }
            case 'selectSession':
                await this.host.activate(message.name);
                await this.attach(message.name);
                break;
            case 'newSession': {
                // Like Positron's: which language, and which R when there are several.
                const rs = await this.host.rVersions();
                const items: Array<vscode.QuickPickItem & { language: SessionLanguage; rBinaryPath?: string }> =
                    rs.length > 1
                        ? rs.map((r) => ({ label: r.label, description: r.description, detail: r.detail, language: 'r', rBinaryPath: r.rBinaryPath }))
                        : [{ label: rs[0]?.label ?? 'R', language: 'r' }];
                items.push({ label: 'Python', language: 'python' });
                const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Start a new session' });
                if (pick) {
                    await this.host.newSession(pick.language, pick.rBinaryPath);
                }
                break;
            }
            case 'restart':
                if (session) {
                    await this.host.restart(session.name);
                }
                break;
            case 'stop':
                if (session) {
                    await this.host.stop(session.name);
                }
                break;
            case 'clear':
                session?.clear();
                break;
            case 'rename':
                if (session) {
                    await this.host.rename(session.name);
                }
                break;
        }
    }

    private sendTranscript(): void {
        const session = this.active ? this.sessions.get(this.active) : undefined;
        this.post({ type: 'transcript', session: this.active ?? '', items: session?.items ?? [] });
    }

    private sendState(): void {
        const session = this.active ? this.sessions.get(this.active) : undefined;
        const sessions = [...new Set([...this.names, ...(this.active ? [this.active] : [])])]
            .map((id) => ({ id, label: this.labels.get(id) ?? id, language: this.languageOf(id) }))
            .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
        this.post({
            type: 'state',
            sessions,
            active: this.active,
            language: this.active ? this.languageOf(this.active) : undefined,
            status: session?.status,
            version: session?.version,
            queued: session?.queued ?? 0,
            prompt: session?.prompt,
            fresh: session ? !session.items.some((item) => item.kind === 'input') : undefined,
            pairs: this.pairSettings(this.active ? this.languageOf(this.active) : 'r'),
        });
    }

    /** VS Code's auto-closing settings for the language, as its editors use them. */
    private pairSettings(language: SessionLanguage): PairSettings {
        const editor = vscode.workspace.getConfiguration('editor', { languageId: language });
        const pick = <T extends string>(key: string, allowed: readonly T[], fallback: T): T => {
            const value = editor.get<string>(key);
            return allowed.includes(value as T) ? (value as T) : fallback;
        };
        const modes = ['always', 'languageDefined', 'beforeWhitespace', 'never'] as const;
        return {
            brackets: pick('autoClosingBrackets', modes, defaultPairSettings.brackets),
            quotes: pick('autoClosingQuotes', modes, defaultPairSettings.quotes),
            surround: pick('autoSurround', ['languageDefined', 'quotes', 'brackets', 'never'] as const, defaultPairSettings.surround),
            deletePair: pick('autoClosingDelete', ['always', 'auto', 'never'] as const, defaultPairSettings.deletePair),
        };
    }

    private post(message: ToView): void {
        if (this.view && this.viewReady) {
            void this.view.webview.postMessage(message);
        }
    }

    dispose(): void {
        for (const timer of this.saveTimers.values()) {
            clearTimeout(timer);
        }
        for (const [name, session] of this.sessions) {
            void this.context.workspaceState.update(TRANSCRIPT_KEY + name, session.items);
            session.detach();
        }
        this.sessions.clear();
        for (const d of this.disposables) {
            d.dispose();
        }
    }

    private html(webview: vscode.Webview): string {
        const base = vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'html', 'console');
        const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(base, 'console.js'));
        const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(base, 'console.css'));
        const nonce = getNonce();
        return `<!DOCTYPE html>
            <html lang="en">
            <head>
                <meta charset="UTF-8">
                <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource} data:; script-src 'nonce-${nonce}';">
                <meta name="viewport" content="width=device-width, initial-scale=1.0">
                <link href="${styleUri}" rel="stylesheet">
                <title>Console</title>
            </head>
            <body>
                <div id="svelte-root"></div>
                <script nonce="${nonce}" src="${scriptUri}"></script>
            </body>
            </html>`;
    }
}
