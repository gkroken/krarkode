import { describe, expect, test, vi } from 'vitest';
import type { TranscriptItem, TranscriptOp } from '../../html/console/protocol';
import { applyOps } from '../../html/console/transcript';
import { ConsoleSession, ReplLike, shortVersion, trimTranscript } from '../consoleSession';
import { byteToUtf16, ReplClient, ReplProcess, utf16ToByte } from '../replClient';

function fakeClient() {
    const client = {
        execute: vi.fn<(code: string) => void>(),
        inputReply: vi.fn<(value: string) => void>(),
        interrupt: vi.fn<() => void>(),
        dispose: vi.fn<() => void>(),
    };
    return client satisfies ReplLike;
}

/** A session wired to a fake client, with the view's copy of the transcript kept by applyOps. */
function setup(items: TranscriptItem[] = [], maxChars?: number) {
    const view = { items: items.slice(), resets: 0, states: 0 };
    let session: ConsoleSession;
    // eslint-disable-next-line prefer-const
    session = new ConsoleSession(
        'R',
        items,
        {
            ops: (ops: TranscriptOp[]) => {
                view.items = applyOps(view.items, ops);
            },
            reset: () => {
                view.resets++;
                view.items = session.items.slice();
            },
            state: () => {
                view.states++;
            },
        },
        maxChars,
    );
    const client = fakeClient();
    session.attach(client);
    return { session, client, view };
}

describe('ConsoleSession', () => {
    test("code from a file keeps its location to the kernel, also when queued (Ark's breakpoints)", () => {
        const { session, client } = setup();
        const location = {
            uri: 'file:///w/a.R',
            range: { start: { line: 2, character: 0 }, end: { line: 4, character: 1 } },
        };
        session.execute('f()', location);
        session.execute('g()');
        session.handleEvent({ type: 'ready', r_version: 'R version 4.5.3 (2026-03-11)', completion: true });
        expect(client.execute).toHaveBeenCalledWith('f()', location);
        session.handleEvent({ type: 'done' });
        expect(client.execute).toHaveBeenLastCalledWith('g()');
    });

    test('waits for ready, then runs queued code in order', () => {
        const { session, client, view } = setup();
        session.execute('1 + 1');
        session.execute('2 + 2');
        expect(client.execute).not.toHaveBeenCalled();
        expect(session.queued).toBe(2);
        session.handleEvent({ type: 'ready', r_version: 'R version 4.5.3 (2026-03-11)', completion: true });
        expect(session.version).toBe('R 4.5.3');
        expect(client.execute).toHaveBeenCalledWith('1 + 1');
        expect(session.status).toBe('busy');
        session.handleEvent({ type: 'output', text: '[1] ' });
        session.handleEvent({ type: 'output', text: '2\n' });
        session.handleEvent({ type: 'done' });
        expect(client.execute).toHaveBeenLastCalledWith('2 + 2');
        session.handleEvent({ type: 'done' });
        expect(session.status).toBe('idle');
        expect(view.items).toEqual([
            { kind: 'input', code: '1 + 1' },
            { kind: 'output', text: '[1] 2\n' },
            { kind: 'input', code: '2 + 2' },
        ]);
        expect(view.items).toEqual(session.items);
    });

    test('a prompt is answered once, and a password is never kept', () => {
        const { session, client, view } = setup();
        session.handleEvent({ type: 'ready', r_version: null, completion: false });
        session.execute('keyring::key_set("x")');
        session.handleEvent({ type: 'input_request', prompt: 'Password: ', password: true });
        session.inputReply('s3cret');
        session.inputReply('again');
        expect(client.inputReply).toHaveBeenCalledTimes(1);
        expect(client.inputReply).toHaveBeenCalledWith('s3cret');
        expect(JSON.stringify(session.items)).not.toContain('s3cret');
        expect(view.items[1]).toEqual({ kind: 'prompt', prompt: 'Password: ', password: true, state: 'answered' });
    });

    test('a plain answer is kept; a prompt R stops waiting on is cancelled, and no reply is sent', () => {
        const { session, client } = setup();
        session.handleEvent({ type: 'ready', r_version: null, completion: false });
        session.execute('readline()');
        session.handleEvent({ type: 'input_request', prompt: 'Name: ', password: false });
        session.inputReply('Ada');
        expect(session.items[1]).toMatchObject({ answer: 'Ada', state: 'answered' });
        session.handleEvent({ type: 'input_request', prompt: 'Again: ', password: false });
        session.handleEvent({ type: 'input_cancelled' });
        session.inputReply('late');
        expect(client.inputReply).toHaveBeenCalledTimes(1);
        expect(session.items[2]).toMatchObject({ state: 'cancelled' });
    });

    test("the kernel's prompt (browser()) shows, and is kept with the code run at it", () => {
        const { session, view } = setup();
        session.handleEvent({ type: 'ready', r_version: null, completion: false });
        session.handleEvent({ type: 'prompt', input: '> ', continuation: '+ ' });
        expect(session.prompt).toBeUndefined();
        session.execute('f()');
        session.handleEvent({ type: 'prompt', input: 'Browse[1]> ', continuation: '+ ' });
        session.handleEvent({ type: 'done' });
        expect(session.prompt).toBe('Browse[1]>');
        session.execute('x');
        session.handleEvent({ type: 'done' });
        session.handleEvent({ type: 'prompt', input: '> ', continuation: '+ ' });
        expect(session.prompt).toBeUndefined();
        session.execute('1');
        expect(view.items.filter((i) => i.kind === 'input')).toEqual([
            { kind: 'input', code: 'f()' },
            { kind: 'input', code: 'x', prompt: 'Browse[1]>' },
            { kind: 'input', code: '1' },
        ]);
    });

    test('interrupt drops the queue', () => {
        const { session, client } = setup();
        session.handleEvent({ type: 'ready', r_version: null, completion: false });
        session.execute('Sys.sleep(10)');
        session.execute('1');
        session.interrupt();
        expect(client.interrupt).toHaveBeenCalled();
        expect(session.queued).toBe(0);
        session.handleEvent({ type: 'done' });
        expect(client.execute).toHaveBeenCalledTimes(1);
    });

    test('clear keeps a prompt R is waiting on', () => {
        const { session, view } = setup();
        session.handleEvent({ type: 'ready', r_version: null, completion: false });
        session.execute('readline()');
        session.handleEvent({ type: 'input_request', prompt: '? ', password: false });
        session.clear();
        expect(view.items).toEqual([{ kind: 'prompt', prompt: '? ', password: false, state: 'open' }]);
    });

    test('the console process exiting marks the session exited, once', () => {
        const { session, view } = setup();
        session.handleEvent({ type: 'disconnected', message: 'Kernel gone' });
        session.handleEvent({ type: 'exit', code: 0 });
        expect(session.status).toBe('exited');
        expect(view.items.filter((i) => i.kind === 'info')).toHaveLength(1);
        expect(session.isConnected).toBe(false);
    });

    test('a transcript grown too long is trimmed and sent whole', () => {
        const { session, view } = setup([], 100);
        session.handleEvent({ type: 'ready', r_version: null, completion: false });
        for (let i = 0; i < 10; i++) {
            session.execute(`x${i}`);
            session.handleEvent({ type: 'output', text: 'y'.repeat(20) });
            session.handleEvent({ type: 'done' });
        }
        expect(view.resets).toBeGreaterThan(0);
        expect(view.items).toEqual(session.items);
        expect(session.items[0]).toMatchObject({ kind: 'info' });
        expect(JSON.stringify(session.items)).toContain('x9');
    });
});

describe('helpers', () => {
    test('shortVersion', () => {
        expect(shortVersion('R version 4.5.3 (2026-03-11)')).toBe('R 4.5.3');
        expect(shortVersion(null)).toBeUndefined();
    });

    test('trimTranscript keeps the end of one huge output', () => {
        const items = trimTranscript([{ kind: 'output', text: 'a'.repeat(50) + 'b'.repeat(100) }], 100);
        expect(items[1]).toEqual({ kind: 'output', text: 'b'.repeat(80) });
    });

    test('UTF-16 and UTF-8 offsets', () => {
        const code = 'ø <- "æ"; ø';
        expect(utf16ToByte(code, 1)).toBe(2);
        expect(byteToUtf16(code, utf16ToByte(code, 9))).toBe(9);
    });
});

describe('ReplClient', () => {
    function fakeProc() {
        let onLine: (line: string) => void = () => undefined;
        let onExit: (code: number | null) => void = () => undefined;
        const written: Array<Record<string, unknown>> = [];
        const proc: ReplProcess = {
            write: (line) => written.push(JSON.parse(line)),
            onLine: (l) => (onLine = l),
            onExit: (l) => (onExit = l),
            kill: vi.fn(),
        };
        return { proc, written, line: (l: string) => onLine(l), exit: (c: number | null) => onExit(c) };
    }

    test('completion converts offsets both ways and matches replies by id', async () => {
        const f = fakeProc();
        const events: unknown[] = [];
        const client = new ReplClient(f.proc, (e) => events.push(e));
        const code = 'ø <- Sys.ti';
        const pending = client.complete(code, code.length);
        expect(f.written[0]).toMatchObject({ type: 'complete', cursor: Buffer.byteLength(code) });
        const start = Buffer.byteLength('ø <- ');
        f.line(JSON.stringify({ type: 'completions', id: f.written[0].id, items: [{ value: 'Sys.time()', start, end: start + 6 }] }));
        await expect(pending).resolves.toEqual([{ value: 'Sys.time()', description: undefined, start: 5, end: 11 }]);
        expect(events).toEqual([]);
    });

    test('events pass through; the process exiting answers waiting requests', async () => {
        const f = fakeProc();
        const events: Array<{ type: string }> = [];
        const client = new ReplClient(f.proc, (e) => events.push(e));
        f.line('{"type":"output","text":"hi"}');
        f.line('not json');
        f.line('{"event":"error","message":"fatal"}');
        const pending = client.isComplete('1 +');
        f.exit(1);
        await expect(pending).resolves.toBe(true);
        expect(events.map((e) => e.type)).toEqual(['output', 'exit']);
        expect(client.isClosed).toBe(true);
    });
});
