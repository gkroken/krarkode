import { describe, expect, test, vi } from 'vitest';

vi.mock('vscode', () => {
    class EventEmitter<T> {
        private listeners: Array<(e: T) => void> = [];
        event = (listener: (e: T) => void) => {
            this.listeners.push(listener);
            return { dispose: () => undefined };
        };
        fire(e: T) {
            for (const l of [...this.listeners]) {
                l(e);
            }
        }
        dispose() {
            this.listeners = [];
        }
    }
    return { EventEmitter, default: {} };
});

import * as vscode from 'vscode';
import {
    ArkDebugAdapter,
    ArkDebugBridge,
    DapReader,
    DapSocket,
    RBreakpoint,
    dapFrame,
    serverPort,
} from '../arkDebugBridge';

type Msg = Record<string, unknown> & { seq: number; type: string };

const flush = () => new Promise((r) => setTimeout(r, 0));

/**
 * Ark's DAP server, as far as the bridge sees it: answers the handshake, records what
 * it is sent, and lets the test send events.
 */
class FakeArk implements DapSocket {
    readonly received: Msg[] = [];
    private readonly reader = new DapReader();
    private data?: (chunk: Buffer) => void;
    private seq = 1000;
    stackFrames: unknown[] = [];
    destroyed = false;

    write(data: string): void {
        for (const m of this.reader.push(Buffer.from(data, 'utf8')) as Msg[]) {
            this.received.push(m);
            const auto: Record<string, unknown> = {
                initialize: { supportsRestartRequest: true, supportsConditionalBreakpoints: true },
                attach: undefined,
                threads: { threads: [{ id: -1, name: 'R console' }] },
                stackTrace: { stackFrames: this.stackFrames },
                setBreakpoints: { breakpoints: [] },
                setExceptionBreakpoints: undefined,
                disconnect: undefined,
            };
            if (String(m.command) in auto) {
                this.reply(m, auto[String(m.command)]);
            }
        }
    }

    on(event: string, listener: (...args: never[]) => void): void {
        if (event === 'data') {
            this.data = listener as (chunk: Buffer) => void;
        }
    }

    destroy(): void {
        this.destroyed = true;
    }

    reply(request: Msg, body: unknown, success = true): void {
        // Asynchronous, as from a socket.
        queueMicrotask(() =>
            this.send({ type: 'response', request_seq: request.seq, command: request.command, success, body }),
        );
    }

    send(message: Record<string, unknown>): void {
        this.data?.(Buffer.from(dapFrame({ seq: ++this.seq, ...message }), 'utf8'));
    }

    commands(): string[] {
        return this.received.map((m) => String(m.command));
    }
}

function setup(opts: { isR?: boolean; breakpoints?: RBreakpoint[]; filters?: string[] } = {}) {
    let filters = opts.filters ?? [];
    const start = new vscode.EventEmitter<void>();
    const death = new vscode.EventEmitter<void>();
    const message = new vscode.EventEmitter<{ commId: string; data: unknown }>();
    const bpChange = new vscode.EventEmitter<unknown>();
    const opened: Array<{ commId: string; target: string; data: unknown }> = [];
    const ark = new FakeArk();
    let breakpoints = opts.breakpoints ?? [];
    let uiStarts = 0;
    const executed: string[] = [];
    let adapter: ArkDebugAdapter | undefined;
    const toVsCode: Msg[] = [];
    const bridge = new ArkDebugBridge(
        {
            onDidStart: start.event,
            onDidDetectKernelDeath: death.event,
            onDidReceiveCommMessage: message.event,
            sendCommOpen: (commId, target, data) => opened.push({ commId, target, data }),
        },
        {
            isR: () => opts.isR ?? true,
            connect: () => ark,
            startUi: () => {
                uiStarts++;
                // VS Code asks for the adapter when it starts the session.
                adapter = bridge.createAdapter();
                adapter.onDidSendMessage((m) => toVsCode.push(m as unknown as Msg));
                return Promise.resolve(true);
            },
            execute: (code) => executed.push(code),
            breakpoints: () => breakpoints,
            exceptionFilters: { get: () => filters, set: (f) => { filters = f; } },
            onDidChangeBreakpoints: bpChange.event,
            log: () => undefined,
        },
    );
    const comm = (data: unknown) => message.fire({ commId: opened[opened.length - 1].commId, data });
    /** Ark's prompt_state, on the UI comm. */
    const prompt = (input: string) =>
        message.fire({ commId: 'ui-1', data: { method: 'prompt_state', params: { input_prompt: input, continuation_prompt: '+ ' } } });
    /** R leaving its debugger, as Ark tells it: stop_debug, continued, then the usual prompt. */
    const leave = () => {
        comm({ method: 'stop_debug' });
        ark.send({ type: 'event', event: 'continued', body: { threadId: -1 } });
        prompt('> ');
    };
    const connect = async () => {
        start.fire();
        comm({ method: 'server_started', params: { port: 4321 } });
        for (let i = 0; i < 10; i++) {
            await flush();
        }
    };
    let vsSeq = 0;
    const vsRequest = (command: string, args: unknown = {}) => {
        adapter!.handleMessage({ seq: ++vsSeq, type: 'request', command, arguments: args } as never);
        return vsSeq;
    };
    /** VS Code's start of a debug session: initialize, attach, configurationDone. */
    const vsHandshake = () => {
        vsRequest('initialize', { adapterID: 'ark' });
        vsRequest('attach', {});
        vsRequest('configurationDone');
    };
    return {
        bridge, ark, opened, comm, prompt, leave, connect, executed, start, death, bpChange, toVsCode, vsRequest, vsHandshake,
        get adapter() { return adapter; },
        get uiStarts() { return uiStarts; },
        get filters() { return filters; },
        setBreakpoints: (b: RBreakpoint[]) => { breakpoints = b; },
    };
}

describe('DapReader', () => {
    test('reads messages split across chunks and several in one', () => {
        const r = new DapReader();
        const a = dapFrame({ seq: 1, type: 'event', event: 'stopped' });
        const b = dapFrame({ seq: 2, type: 'event', event: 'output', body: { output: 'å' } });
        const all = Buffer.from(a + b, 'utf8');
        expect(r.push(all.subarray(0, 10))).toEqual([]);
        const out = r.push(all.subarray(10, all.length - 3));
        expect(out.map((m) => m.seq)).toEqual([1]);
        expect(r.push(all.subarray(all.length - 3)).map((m) => m.seq)).toEqual([2]);
    });

    test("Ark's server_started port, wherever it puts it", () => {
        expect(serverPort({ method: 'server_started', params: { port: 9 } })).toBe(9);
        expect(serverPort({ msg_type: 'server_started', content: { port: 8 } })).toBe(8);
        expect(serverPort({ method: 'start_debug' })).toBeUndefined();
    });
});

describe('ArkDebugBridge', () => {
    test('an R session gets its DAP server asked for; a Python one does not', () => {
        const r = setup();
        r.start.fire();
        expect(r.opened).toEqual([
            { commId: expect.stringMatching(/^dap-/), target: 'ark_dap', data: { ip_address: '127.0.0.1' } },
        ]);
        const py = setup({ isR: false });
        py.start.fire();
        expect(py.opened).toEqual([]);
    });

    test('connects, and gives Ark the breakpoints VS Code has, without showing the debugger', async () => {
        const t = setup({ breakpoints: [{ path: '/w/a.R', line: 3 }, { path: '/w/a.R', line: 7, condition: 'x > 1' }] });
        await t.connect();
        expect(t.ark.commands()).toEqual(['initialize', 'attach', 'threads', 'setBreakpoints', 'stackTrace']);
        // Ark drops the connection on a `threads` request that has arguments.
        expect(t.ark.received.find((m) => m.command === 'threads')).not.toHaveProperty('arguments');
        const set = t.ark.received.find((m) => m.command === 'setBreakpoints')!;
        expect(set.arguments).toMatchObject({
            source: { path: '/w/a.R' },
            breakpoints: [{ line: 3 }, { line: 7, condition: 'x > 1' }],
            lines: [3, 7],
        });
        expect(t.uiStarts).toBe(0);
    });

    test('breakpoints follow VS Code; a file whose last one goes gets an empty list', async () => {
        const t = setup({ breakpoints: [{ path: '/w/a.R', line: 3 }] });
        await t.connect();
        t.ark.received.length = 0;
        t.setBreakpoints([{ path: '/w/b.R', line: 1 }]);
        t.bpChange.fire(undefined);
        for (let i = 0; i < 5; i++) {
            await flush();
        }
        const sets = t.ark.received.filter((m) => m.command === 'setBreakpoints').map((m) => m.arguments);
        expect(sets).toEqual([
            expect.objectContaining({ source: { path: '/w/b.R' }, lines: [1] }),
            expect.objectContaining({ source: { path: '/w/a.R' }, breakpoints: [], lines: [] }),
        ]);
    });

    test('R stopping opens a VS Code debug session, which sees the stop once ready', async () => {
        const t = setup();
        await t.connect();
        t.comm({ method: 'start_debug' });
        t.ark.send({ type: 'event', event: 'stopped', body: { reason: 'step', threadId: -1 } });
        await flush();
        expect(t.uiStarts).toBe(1);
        t.vsHandshake();
        const [init, attach, initialized, done, stopped] = t.toVsCode;
        expect(init).toMatchObject({ type: 'response', command: 'initialize', success: true });
        // Restart isn't passed on: Ark would ask a Positron frontend to do it. VS Code
        // sends configurationDone only when told it may.
        expect(init.body).toEqual({
            supportsConditionalBreakpoints: true,
            supportsConfigurationDoneRequest: true,
            supportTerminateDebuggee: false,
        });
        expect(attach).toMatchObject({ command: 'attach', success: true });
        expect(initialized).toMatchObject({ type: 'event', event: 'initialized' });
        expect(done).toMatchObject({ command: 'configurationDone' });
        expect(stopped).toMatchObject({ type: 'event', event: 'stopped', body: { threadId: -1 } });
        expect(t.bridge.isDebugging).toBe(true);
    });

    test("the session's requests go to Ark renumbered, and the answers come back under VS Code's numbers", async () => {
        const t = setup();
        await t.connect();
        t.ark.send({ type: 'event', event: 'stopped', body: { reason: 'step', threadId: -1 } });
        await flush();
        t.vsHandshake();
        t.toVsCode.length = 0;
        const vsSeq = t.vsRequest('scopes', { frameId: 2 });
        const atArk = t.ark.received[t.ark.received.length - 1];
        expect(atArk).toMatchObject({ type: 'request', command: 'scopes', arguments: { frameId: 2 } });
        expect(atArk.seq).not.toBe(vsSeq);
        t.ark.reply(atArk, { scopes: [{ name: 'Locals', variablesReference: 5 }] });
        await flush();
        expect(t.toVsCode).toEqual([
            expect.objectContaining({
                type: 'response',
                request_seq: vsSeq,
                command: 'scopes',
                body: { scopes: [{ name: 'Locals', variablesReference: 5 }] },
            }),
        ]);
    });

    test('R leaving its debugger ends the session without quitting anything in R', async () => {
        const t = setup({ breakpoints: [{ path: '/w/a.R', line: 3 }] });
        await t.connect();
        t.comm({ method: 'start_debug' });
        t.ark.send({ type: 'event', event: 'stopped', body: { reason: 'step', threadId: -1 } });
        await flush();
        t.vsHandshake();
        t.leave();
        await flush();
        expect(t.toVsCode[t.toVsCode.length - 1]).toMatchObject({ type: 'event', event: 'terminated' });
        t.ark.received.length = 0;
        t.vsRequest('disconnect', { restart: false });
        await flush();
        expect(t.ark.commands()).not.toContain('disconnect');
        // Back to the bridge keeping breakpoints.
        expect(t.ark.commands()).toContain('setBreakpoints');
        expect(t.bridge.isDebugging).toBe(false);
    });

    test('a step keeps the session: stop_debug then a Browse prompt and a new stop', async () => {
        const t = setup();
        await t.connect();
        t.comm({ method: 'start_debug' });
        t.ark.send({ type: 'event', event: 'stopped', body: { reason: 'step', threadId: -1 } });
        await flush();
        t.vsHandshake();
        t.vsRequest('next', { threadId: -1 });
        // Ark, stepping: R leaves the Browse prompt for the next line and comes back.
        t.comm({ method: 'stop_debug' });
        t.ark.send({ type: 'event', event: 'continued', body: { threadId: -1 } });
        await flush();
        t.comm({ method: 'start_debug' });
        t.prompt('Browse[1]> ');
        t.ark.send({ type: 'event', event: 'stopped', body: { reason: 'step', threadId: -1 } });
        await flush();
        const events = t.toVsCode.filter((m) => m.type === 'event').map((m) => m.event);
        expect(events).toEqual(['initialized', 'stopped', 'continued', 'stopped']);
        // A slow step: stop_debug, and no prompt yet: still running, still a session.
        t.comm({ method: 'stop_debug' });
        await flush();
        expect(t.toVsCode.some((m) => m.event === 'terminated')).toBe(false);
        // ... then R is back at its usual prompt: over.
        t.prompt('> ');
        expect(t.toVsCode[t.toVsCode.length - 1]).toMatchObject({ event: 'terminated' });
    });

    test('the Errors/Warnings choice made in a session is kept and given to the next R session', async () => {
        const t = setup();
        await t.connect();
        t.ark.send({ type: 'event', event: 'stopped', body: { reason: 'step', threadId: -1 } });
        await flush();
        t.vsHandshake();
        t.vsRequest('setExceptionBreakpoints', { filters: ['error'] });
        expect(t.filters).toEqual(['error']);
        const next = setup({ filters: ['error', 'warning'] });
        await next.connect();
        const set = next.ark.received.find((m) => m.command === 'setExceptionBreakpoints');
        expect(set?.arguments).toEqual({ filters: ['error', 'warning'] });
        const none = setup();
        await none.connect();
        expect(none.ark.commands()).not.toContain('setExceptionBreakpoints');
    });

    test("Ark's step commands run in the console, as typed", async () => {
        const t = setup();
        await t.connect();
        t.comm({ method: 'execute', params: { command: 'n' } });
        t.comm({ jsonrpc: '2.0', method: 'execute', params: { command: 'Q' } });
        t.comm({ method: 'execute', params: {} });
        expect(t.executed).toEqual(['n', 'Q']);
    });

    test("VS Code's Stop while R is in its debugger quits it, as Positron's does", async () => {
        const t = setup();
        await t.connect();
        t.comm({ method: 'start_debug' });
        t.ark.send({ type: 'event', event: 'stopped', body: { reason: 'step', threadId: -1 } });
        await flush();
        t.vsHandshake();
        t.ark.received.length = 0;
        t.vsRequest('disconnect', { restart: false });
        await flush();
        expect(t.ark.commands()[0]).toBe('disconnect');
    });

    test('a window reloaded while R is in its debugger shows it again', async () => {
        const t = setup();
        t.ark.stackFrames = [{ id: 1, name: 'f()', line: 3, column: 1 }];
        await t.connect();
        expect(t.uiStarts).toBe(1);
        t.vsHandshake();
        expect(t.toVsCode.find((m) => m.event === 'stopped')).toMatchObject({ body: { threadId: -1, reason: 'pause' } });
    });

    test('a stop R leaves before the session is ready ends the session at once', async () => {
        const t = setup();
        await t.connect();
        t.comm({ method: 'start_debug' });
        t.ark.send({ type: 'event', event: 'stopped', body: { reason: 'step', threadId: -1 } });
        await flush();
        t.leave();
        await flush();
        t.vsHandshake();
        expect(t.toVsCode.some((m) => m.event === 'stopped')).toBe(false);
        expect(t.toVsCode[t.toVsCode.length - 1]).toMatchObject({ event: 'terminated' });
    });

    test('code from a file with breakpoints waits for Ark to have them; other code does not', async () => {
        const t = setup({ breakpoints: [{ path: '/w/a.R', line: 3 }] });
        await t.bridge.whenReady('/w/other.R'); // no breakpoints: at once
        let ready = false;
        const waiting = t.bridge.whenReady('/w/a.R').then(() => (ready = true));
        await flush();
        expect(ready).toBe(false);
        await t.connect();
        await waiting;
        expect(ready).toBe(true);
        expect(t.ark.commands()).toContain('setBreakpoints');
        await t.bridge.whenReady('/w/a.R'); // connected: at once
    });

    test('the kernel dying drops the connection and ends a running session', async () => {
        const t = setup();
        await t.connect();
        t.ark.send({ type: 'event', event: 'stopped', body: { reason: 'step', threadId: -1 } });
        await flush();
        t.vsHandshake();
        t.death.fire();
        expect(t.ark.destroyed).toBe(true);
        expect(t.toVsCode[t.toVsCode.length - 1]).toMatchObject({ event: 'terminated' });
        expect(t.bridge.isDebugging).toBe(false);
    });
});
