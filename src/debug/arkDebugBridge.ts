import * as crypto from 'crypto';
import * as vscode from 'vscode';

// R's debugger in VS Code, as Positron does it, on Ark's Debug Adapter Protocol server.
//
// Ark starts that server when a frontend opens its `ark_dap` comm (with the address to
// listen on; it answers with the port) and expects the frontend to stay connected for
// the whole session: breakpoints only reach R through the connection. When R enters
// its debugger (browser(), debug(), a breakpoint) Ark sends `start_debug` on the comm
// and a DAP `stopped` event; when R leaves it, `stop_debug` and `continued`.
//
// VS Code shows its debug toolbar, status bar colour and call stack for as long as a
// debug session runs, which here would be the whole R session. So this bridge holds
// the connection to Ark itself (keeping breakpoints in sync), and starts a VS Code debug
// session only while R is in its debugger: on Ark's `stopped` it starts one, passes the
// session's requests to Ark and Ark's answers back (renumbered), and ends it when R is
// back at its usual prompt. (Ark sends `stop_debug` on every step too, as R leaves the
// Browse prompt to run the next line; what tells a step from leaving is the prompt
// that follows, in Ark's `prompt_state` on the UI comm.) VS Code's Stop sends Ark a
// disconnect, which quits R's debugger (Q).
//
// Stepping goes through the console: for next, step in, step out, continue and quit, Ark
// asks the frontend (`execute` on the comm) to run `n`, `s`, `f`, `c` or `Q` as if the
// user typed it, so the console shows it and its prompt follows.

/** What the bridge needs of the sidecar (ArkSidecarManager has it). */
export interface DebugTransport {
    onDidStart: vscode.Event<void>;
    onDidReceiveCommMessage: vscode.Event<{ commId: string; data: unknown }>;
    onDidDetectKernelDeath: vscode.Event<void>;
    sendCommOpen(commId: string, targetName: string, data: unknown): void;
}

/** A TCP connection to Ark's DAP server (net.Socket has these). */
export interface DapSocket {
    write(data: string): unknown;
    on(event: 'data', listener: (chunk: Buffer) => void): unknown;
    on(event: 'close', listener: () => void): unknown;
    on(event: 'error', listener: (err: Error) => void): unknown;
    destroy(): unknown;
}

/** A source breakpoint in an R file, as VS Code holds it. */
export interface RBreakpoint {
    path: string;
    line: number;
    condition?: string;
    logMessage?: string;
}

export interface DebugBridgeHost {
    /** Whether the session the sidecar follows is an R one (Python has no Ark). */
    isR(): boolean;
    connect(port: number): DapSocket;
    /** Starts a VS Code debug session of type `ark`, which calls createAdapter(). */
    startUi(): Thenable<boolean>;
    /** Runs a debugger command (n, s, f, c, Q) in the session's console, as typed. */
    execute(command: string): void;
    breakpoints(): RBreakpoint[];
    /**
     * The Errors/Warnings/Interrupts choice (setExceptionBreakpoints' filters), kept
     * across sessions: VS Code sends it only while a debug session runs, so a new R
     * session gets it from here.
     */
    exceptionFilters: { get(): string[]; set(filters: string[]): void };
    onDidChangeBreakpoints: vscode.Event<unknown>;
    log(message: string): void;
    /** Each DAP message, for krarkode.logging.runtime = trace. */
    trace?(message: string): void;
}

function summary(m: Record<string, unknown>): string {
    return `${String(m.type)} ${String(m.command ?? m.event ?? '')} seq=${String(m.seq)}${
        m.request_seq !== undefined ? ` request_seq=${String(m.request_seq)}` : ''
    }${m.success === false ? ` failed: ${String(m.message)}` : ''}`;
}

type DapMessage = { seq: number; type: string; [key: string]: unknown };
type Pending = { resolve: (body: unknown) => void; reject: (err: Error) => void };

export const DAP_COMM_TARGET = 'ark_dap';

/** Splits a DAP byte stream into messages (Content-Length framing). */
export class DapReader {
    private buffer = Buffer.alloc(0);

    push(chunk: Buffer): DapMessage[] {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        const out: DapMessage[] = [];
        for (;;) {
            const headerEnd = this.buffer.indexOf('\r\n\r\n');
            if (headerEnd < 0) {
                return out;
            }
            const header = this.buffer.subarray(0, headerEnd).toString('ascii');
            const length = Number(/Content-Length:\s*(\d+)/i.exec(header)?.[1]);
            if (!Number.isFinite(length)) {
                // Not DAP: drop what can't be read rather than loop on it.
                this.buffer = this.buffer.subarray(headerEnd + 4);
                continue;
            }
            const start = headerEnd + 4;
            if (this.buffer.length < start + length) {
                return out;
            }
            const body = this.buffer.subarray(start, start + length).toString('utf8');
            this.buffer = this.buffer.subarray(start + length);
            try {
                out.push(JSON.parse(body) as DapMessage);
            } catch {
                // A message that doesn't parse is skipped.
            }
        }
    }
}

export function dapFrame(message: object): string {
    const body = JSON.stringify(message);
    return `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

/** The port in Ark's server_started message (its shape has varied: params, content). */
export function serverPort(data: unknown): number | undefined {
    if (!isRecord(data)) {
        return undefined;
    }
    for (const place of [data.params, data.content, data]) {
        if (isRecord(place) && typeof place.port === 'number') {
            return place.port;
        }
    }
    return undefined;
}

export class ArkDebugBridge implements vscode.Disposable {
    private commId: string | undefined;
    private socket: DapSocket | undefined;
    private reader = new DapReader();
    private seq = 0;
    private readonly internal = new Map<number, Pending>();
    private readonly forwarded = new Map<number, { adapter: ArkDebugAdapter; seq: number }>();
    private capabilities: Record<string, unknown> = {};
    private ready = false;
    private threadId = 1;
    private adapter: ArkDebugAdapter | undefined;
    private uiStarting = false;
    /** Ark's events from before the VS Code session was ready for them. */
    private held: DapMessage[] = [];
    /** R is in its debugger (start_debug without stop_debug since). */
    private debugging = false;
    /** stop_debug came: the session ends if the next prompt isn't a Browse one. */
    private leaving = false;
    /** Waiting for the connection and its first breakpoints (whenReady). */
    private waiters: Array<() => void> = [];
    /** Files Ark has breakpoints for, from this bridge or a VS Code session. */
    private readonly synced = new Set<string>();
    private readonly disposables: vscode.Disposable[] = [];

    constructor(
        private readonly transport: DebugTransport,
        private readonly host: DebugBridgeHost,
    ) {
        this.disposables.push(
            transport.onDidStart(() => this.open()),
            transport.onDidDetectKernelDeath(() => this.reset('kernel died')),
            transport.onDidReceiveCommMessage((e) => {
                if (e.commId === this.commId) {
                    this.commMessage(e.data);
                } else if (isRecord(e.data) && e.data.method === 'prompt_state') {
                    this.prompt(e.data.params);
                }
            }),
            host.onDidChangeBreakpoints(() => {
                if (!this.adapter) {
                    void this.syncBreakpoints();
                }
            }),
        );
    }

    dispose(): void {
        this.reset('disposed');
        for (const d of this.disposables) {
            d.dispose();
        }
    }

    /**
     * Resolves once Ark has the breakpoints of `path` (or at once if it has none, or
     * after `timeoutMs`). Code run from a file waits for it: Ark puts breakpoints into
     * code as it runs, so code run before the connection is up (the first Ctrl+Enter
     * starts R) would miss them.
     */
    whenReady(path: string, timeoutMs = 10_000): Promise<void> {
        if (this.ready || !this.host.isR() || !this.host.breakpoints().some((b) => b.path === path)) {
            return Promise.resolve();
        }
        return new Promise((resolve) => {
            const done = () => {
                clearTimeout(timer);
                this.waiters = this.waiters.filter((w) => w !== done);
                resolve();
            };
            const timer = setTimeout(() => {
                this.host.log(`Debugger: ran code from ${path} before Ark had its breakpoints`);
                done();
            }, timeoutMs);
            this.waiters.push(done);
        });
    }

    /** True while R is stopped in its debugger. */
    get isDebugging(): boolean {
        return this.debugging;
    }

    /** VS Code's debug session asks for its adapter: this bridge, seen from VS Code. */
    createAdapter(): ArkDebugAdapter {
        this.adapter?.end();
        this.adapter = new ArkDebugAdapter(this);
        return this.adapter;
    }

    // --- Ark side ---

    /** The sidecar (re)started: a new session, or the same one reattached. */
    private open(): void {
        this.reset('sidecar started');
        if (!this.host.isR()) {
            return;
        }
        this.commId = `dap-${crypto.randomUUID()}`;
        this.transport.sendCommOpen(this.commId, DAP_COMM_TARGET, { ip_address: '127.0.0.1' });
        this.host.log(`Debugger: asked Ark for its DAP server (${this.commId})`);
    }

    private reset(why: string): void {
        if (this.commId || this.socket) {
            this.host.log(`Debugger: disconnected (${why})`);
        }
        this.commId = undefined;
        this.socket?.destroy();
        this.socket = undefined;
        this.reader = new DapReader();
        this.ready = false;
        this.debugging = false;
        this.leaving = false;
        this.held = [];
        this.synced.clear();
        for (const p of this.internal.values()) {
            p.reject(new Error(`Disconnected from Ark (${why}).`));
        }
        this.internal.clear();
        this.forwarded.clear();
        this.adapter?.end();
    }

    private commMessage(data: unknown): void {
        const method = isRecord(data) && typeof data.method === 'string' ? data.method : undefined;
        if (method === 'start_debug') {
            this.debugging = true;
            this.leaving = false;
            return;
        }
        if (method === 'stop_debug') {
            // A step, or R leaving its debugger: the prompt that follows tells (prompt()).
            this.debugging = false;
            this.leaving = true;
            return;
        }
        if (method === 'execute') {
            const params = isRecord(data) ? data.params : undefined;
            const command = isRecord(params) && typeof params.command === 'string' ? params.command : undefined;
            if (command) {
                this.host.execute(command);
            }
            return;
        }
        const port = serverPort(data);
        if (port !== undefined && !this.socket) {
            this.connect(port);
        }
    }

    /** Ark's prompt_state: R is at a Browse prompt (its debugger), or not. */
    private prompt(params: unknown): void {
        const input = isRecord(params) && typeof params.input_prompt === 'string' ? params.input_prompt : '';
        if (/^Browse\[\d+\]>/.test(input)) {
            this.leaving = false;
            return;
        }
        if (!this.leaving) {
            return;
        }
        this.leaving = false;
        this.debugging = false;
        this.held = [];
        // A session still starting ends once VS Code has set it up (configured()).
        if (this.adapter?.configured) {
            this.adapter.end();
        }
    }

    private connect(port: number): void {
        const socket = this.host.connect(port);
        this.socket = socket;
        socket.on('data', (chunk) => {
            if (this.socket === socket) {
                for (const m of this.reader.push(chunk)) {
                    this.fromArk(m);
                }
            }
        });
        socket.on('error', (err) => this.host.log(`Debugger: connection error: ${err.message}`));
        socket.on('close', () => {
            if (this.socket === socket) {
                this.socket = undefined;
                this.ready = false;
                this.adapter?.end();
                this.host.log('Debugger: Ark closed the connection');
            }
        });
        void this.handshake(port);
    }

    private async handshake(port: number): Promise<void> {
        try {
            const caps = await this.request('initialize', {
                clientID: 'krarkode',
                adapterID: 'ark',
                linesStartAt1: true,
                columnsStartAt1: true,
                pathFormat: 'path',
                supportsVariableType: true,
            });
            this.capabilities = isRecord(caps) ? caps : {};
            await this.request('attach', {});
            // No arguments at all: Ark closes the connection on `threads` with an empty object.
            const threads = await this.request('threads');
            const first = isRecord(threads) && Array.isArray(threads.threads) ? threads.threads[0] : undefined;
            if (isRecord(first) && typeof first.id === 'number') {
                this.threadId = first.id;
            }
            this.ready = true;
            this.host.log(`Debugger: connected to Ark on port ${port}`);
            await this.syncBreakpoints();
            const filters = this.host.exceptionFilters.get();
            if (filters.length > 0) {
                await this.request('setExceptionBreakpoints', { filters }).catch((err: Error) =>
                    this.host.log(`Debugger: Errors/Warnings not set: ${err.message}`),
                );
            }
            for (const w of [...this.waiters]) {
                w();
            }
            // Connected while R is already in its debugger (a reloaded window): show it.
            const trace = await this.request('stackTrace', { threadId: this.threadId }).catch(() => undefined);
            if (isRecord(trace) && Array.isArray(trace.stackFrames) && trace.stackFrames.length > 0) {
                this.debugging = true;
                this.stopped({
                    seq: 0,
                    type: 'event',
                    event: 'stopped',
                    body: { reason: 'pause', threadId: this.threadId, allThreadsStopped: true },
                });
            }
        } catch (err) {
            this.host.log(`Debugger: handshake with Ark failed: ${(err as Error).message}`);
        }
    }

    /** Sends Ark the breakpoints of every R file (and none for files that had some). */
    async syncBreakpoints(): Promise<void> {
        if (!this.ready) {
            return;
        }
        const byFile = new Map<string, RBreakpoint[]>();
        for (const bp of this.host.breakpoints()) {
            byFile.set(bp.path, [...(byFile.get(bp.path) ?? []), bp]);
        }
        for (const path of this.synced) {
            if (!byFile.has(path)) {
                byFile.set(path, []);
            }
        }
        for (const [path, bps] of byFile) {
            try {
                await this.request('setBreakpoints', {
                    source: { path },
                    breakpoints: bps.map((b) => ({
                        line: b.line,
                        ...(b.condition ? { condition: b.condition } : {}),
                        ...(b.logMessage ? { logMessage: b.logMessage } : {}),
                    })),
                    lines: bps.map((b) => b.line),
                    sourceModified: false,
                });
                if (bps.length > 0) {
                    this.synced.add(path);
                } else {
                    this.synced.delete(path);
                }
            } catch (err) {
                this.host.log(`Debugger: breakpoints for ${path} not set: ${(err as Error).message}`);
            }
        }
    }

    private request(command: string, args?: unknown): Promise<unknown> {
        const socket = this.socket;
        if (!socket) {
            return Promise.reject(new Error('Not connected to Ark.'));
        }
        const seq = ++this.seq;
        return new Promise((resolve, reject) => {
            this.internal.set(seq, { resolve, reject });
            this.host.trace?.(`Debugger: to Ark: request ${command} seq=${seq}`);
            socket.write(dapFrame({ seq, type: 'request', command, ...(args === undefined ? {} : { arguments: args }) }));
        });
    }

    private fromArk(m: DapMessage): void {
        this.host.trace?.(`Debugger: from Ark: ${summary(m)}`);
        if (m.type === 'response') {
            const requestSeq = Number(m.request_seq);
            const own = this.internal.get(requestSeq);
            if (own) {
                this.internal.delete(requestSeq);
                if (m.success === false) {
                    own.reject(new Error(String(m.message ?? 'Ark refused the request.')));
                } else {
                    own.resolve(m.body);
                }
                return;
            }
            const fwd = this.forwarded.get(requestSeq);
            if (fwd) {
                this.forwarded.delete(requestSeq);
                fwd.adapter.send({ ...m, request_seq: fwd.seq });
            }
            return;
        }
        if (m.type !== 'event') {
            return;
        }
        const event = String(m.event);
        if (event === 'stopped') {
            this.debugging = true;
            this.leaving = false;
            this.stopped(m);
            return;
        }
        if (this.adapter?.configured && !this.adapter.isEnding) {
            this.adapter.send(m);
            if (event === 'terminated') {
                this.adapter.end();
            }
            return;
        }
        if (event === 'continued') {
            this.held = this.held.filter((h) => h.event !== 'stopped');
        }
    }

    /** R stopped in its debugger: show it in a VS Code debug session. */
    private stopped(m: DapMessage): void {
        if (this.adapter?.configured && !this.adapter.isEnding) {
            this.adapter.send(m);
            return;
        }
        this.held = [...this.held.filter((h) => h.event !== 'stopped'), m];
        this.showUi();
    }

    /** Starts a VS Code debug session for what is held, unless one is on its way. */
    private showUi(): void {
        if (this.adapter || this.uiStarting || !this.held.some((h) => h.event === 'stopped')) {
            return;
        }
        this.uiStarting = true;
        Promise.resolve(this.host.startUi()).then(
            (started) => {
                this.uiStarting = false;
                if (!started) {
                    this.host.log('Debugger: VS Code did not start the debug session');
                    this.held = [];
                }
            },
            (err: Error) => {
                this.uiStarting = false;
                this.held = [];
                this.host.log(`Debugger: VS Code did not start the debug session: ${err.message}`);
            },
        );
    }

    // --- Called by the VS Code side (ArkDebugAdapter) ---

    /**
     * Ark's capabilities, less restart (Ark would ask a Positron frontend to do it), and
     * with configurationDone, which the bridge answers itself: it is when the session is
     * ready for what Ark said while it started (VS Code skips it unless told).
     */
    adapterCapabilities(): Record<string, unknown> {
        const { supportsRestartRequest: _restart, ...rest } = this.capabilities;
        return { ...rest, supportsConfigurationDoneRequest: true, supportTerminateDebuggee: false };
    }

    /** The VS Code session is ready: show what Ark said while it was starting. */
    configured(adapter: ArkDebugAdapter): void {
        if (adapter !== this.adapter) {
            return;
        }
        const held = this.held;
        this.held = [];
        if (held.length === 0 && !this.debugging) {
            adapter.end(); // R left its debugger while the session was starting
            return;
        }
        for (const m of held) {
            adapter.send(m);
        }
    }

    forward(adapter: ArkDebugAdapter, request: DapMessage): boolean {
        const socket = this.socket;
        if (!socket || !this.ready) {
            return false;
        }
        const seq = ++this.seq;
        this.forwarded.set(seq, { adapter, seq: request.seq });
        if (request.command === 'setExceptionBreakpoints') {
            const args = request.arguments;
            const filters = isRecord(args) && Array.isArray(args.filters) ? args.filters : [];
            this.host.exceptionFilters.set(filters.filter((f): f is string => typeof f === 'string'));
        }
        if (request.command === 'setBreakpoints') {
            const args = request.arguments;
            const path = isRecord(args) && isRecord(args.source) ? args.source.path : undefined;
            const bps = isRecord(args) && Array.isArray(args.breakpoints) ? args.breakpoints : [];
            if (typeof path === 'string') {
                if (bps.length > 0) {
                    this.synced.add(path);
                } else {
                    this.synced.delete(path);
                }
            }
        }
        this.host.trace?.(`Debugger: to Ark: ${summary({ ...request, seq })} (VS Code's ${request.seq})`);
        socket.write(dapFrame({ ...request, seq }));
        return true;
    }

    /** VS Code's Stop: quit R's debugger, as Positron's Stop does. */
    quit(): void {
        if (this.debugging && this.socket && this.ready) {
            void this.request('disconnect', {}).catch(() => undefined);
        }
    }

    ended(adapter: ArkDebugAdapter): void {
        if (adapter !== this.adapter) {
            return;
        }
        this.adapter = undefined;
        for (const [seq, f] of this.forwarded) {
            if (f.adapter === adapter) {
                this.forwarded.delete(seq);
            }
        }
        void this.syncBreakpoints();
        // R stopped again while this session was ending.
        this.showUi();
    }
}

/** One VS Code debug session's view of the bridge. */
export class ArkDebugAdapter implements vscode.DebugAdapter {
    private readonly _onDidSendMessage = new vscode.EventEmitter<vscode.DebugProtocolMessage>();
    readonly onDidSendMessage = this._onDidSendMessage.event;
    private seq = 0;
    configured = false;
    private ending = false;

    get isEnding(): boolean {
        return this.ending;
    }
    private closed = false;

    constructor(private readonly bridge: ArkDebugBridge) {}

    send(message: Record<string, unknown>): void {
        if (!this.closed) {
            this._onDidSendMessage.fire({ ...message, seq: ++this.seq } as vscode.DebugProtocolMessage);
        }
    }

    /** Ends the VS Code session (R left its debugger, or Ark went away). */
    end(): void {
        if (!this.ending && !this.closed) {
            this.ending = true;
            this.send({ type: 'event', event: 'terminated', body: {} });
        }
    }

    handleMessage(message: vscode.DebugProtocolMessage): void {
        const m = message as DapMessage;
        if (m.type !== 'request' || this.closed) {
            return;
        }
        const reply = (body: unknown = {}, success = true, error?: string) =>
            this.send({
                type: 'response',
                request_seq: m.seq,
                command: m.command,
                success,
                ...(error ? { message: error } : {}),
                body,
            });
        switch (m.command) {
            case 'initialize':
                reply(this.bridge.adapterCapabilities());
                return;
            case 'attach':
            case 'launch':
                reply();
                this.send({ type: 'event', event: 'initialized', body: {} });
                return;
            case 'configurationDone':
                reply();
                this.configured = true;
                this.bridge.configured(this);
                return;
            case 'disconnect':
            case 'terminate':
                if (!this.ending) {
                    this.bridge.quit();
                }
                reply();
                this.dispose();
                return;
            case 'restart':
                reply(undefined, false, 'Restart is not available for R.');
                return;
            default:
                if (!this.bridge.forward(this, m)) {
                    reply(undefined, false, 'Not connected to R.');
                }
        }
    }

    dispose(): void {
        if (this.closed) {
            return;
        }
        this.closed = true;
        this.bridge.ended(this);
        this._onDidSendMessage.dispose();
    }
}
