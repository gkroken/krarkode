// The sidecar's repl mode (ark-sidecar/src/console/repl.rs), one process per session:
// JSON lines in on its stdin, events out on its stdout.

import * as cp from 'child_process';
import * as readline from 'readline';
import type { CompletionItem } from '../html/console/protocol';
import type { JupyterOutput } from '../notebook/outputs';

/**
 * Where code sent to the console came from in a file, as Positron sends it to Ark
 * (execute_request's `positron.code_location`): lines from 0, characters in UTF-8 bytes.
 * Ark puts the file's breakpoints into the code with it.
 */
export interface CodeLocation {
    uri: string;
    range: { start: { line: number; character: number }; end: { line: number; character: number } };
}

export type ReplEvent =
    | { type: 'ready'; r_version: string | null; version?: string | null; completion: boolean }
    | { type: 'output'; text: string }
    | { type: 'done' }
    | { type: 'input_request'; prompt: string; password: boolean }
    | { type: 'input_cancelled' }
    /** The kernel's prompt changed (Ark's prompt_state). */
    | { type: 'prompt'; input: string; continuation: string }
    | { type: 'disconnected'; message: string }
    /** Notebook mode (--notebook): the running cell's number, and its outputs as they are. */
    | { type: 'execution_count'; count: number }
    | { type: 'cell_output'; output: JupyterOutput }
    /** The process exited (not a sidecar event: made here). */
    | { type: 'exit'; code: number | null };

/** What ReplClient needs from a child process; a fake in tests. */
export interface ReplProcess {
    write(line: string): void;
    onLine(listener: (line: string) => void): void;
    onExit(listener: (code: number | null) => void): void;
    kill(): void;
}

export function spawnRepl(
    sidecarPath: string,
    connectionFile: string,
    uiRpcSocket: string | undefined,
    language: 'r' | 'python',
    env: NodeJS.ProcessEnv,
    onStderr: (line: string) => void,
    notebook = false,
): ReplProcess {
    const args = ['repl', '--connection-file', connectionFile, '--language', language];
    if (uiRpcSocket) {
        args.push('--ui-rpc-socket', uiRpcSocket);
    }
    if (notebook) {
        args.push('--notebook');
    }
    const child = cp.spawn(sidecarPath, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    readline.createInterface({ input: child.stderr }).on('line', onStderr);
    const lines = readline.createInterface({ input: child.stdout });
    let exited = false;
    child.on('exit', () => {
        exited = true;
    });
    child.stdin.on('error', () => undefined);
    return {
        write: (line) => {
            if (!exited) {
                child.stdin.write(line + '\n');
            }
        },
        onLine: (listener) => lines.on('line', listener),
        onExit: (listener) => {
            child.on('exit', (code) => listener(code));
            child.on('error', () => listener(null));
        },
        kill: () => {
            if (!exited) {
                child.kill();
            }
        },
    };
}

/** UTF-16 offset → UTF-8 byte offset in `text`. */
export function utf16ToByte(text: string, offset: number): number {
    return Buffer.byteLength(text.slice(0, offset), 'utf8');
}

/** UTF-8 byte offset → UTF-16 offset in `text`. */
export function byteToUtf16(text: string, byteOffset: number): number {
    return Buffer.from(text, 'utf8').subarray(0, byteOffset).toString('utf8').length;
}

const REQUEST_TIMEOUT_MS = 3000;

export class ReplClient {
    private nextId = 1;
    private readonly waiting = new Map<number, (value: unknown) => void>();
    private closed = false;

    constructor(
        private readonly proc: ReplProcess,
        private readonly onEvent: (event: ReplEvent) => void,
        private readonly log: (message: string) => void = () => undefined,
    ) {
        proc.onLine((line) => this.handleLine(line));
        proc.onExit((code) => {
            this.closed = true;
            for (const resolve of this.waiting.values()) {
                resolve(undefined);
            }
            this.waiting.clear();
            this.onEvent({ type: 'exit', code });
        });
    }

    private handleLine(line: string): void {
        let event: { type?: string; id?: number; [key: string]: unknown };
        try {
            event = JSON.parse(line);
        } catch {
            this.log(`repl: ignored a line that isn't JSON: ${line.slice(0, 200)}`);
            return;
        }
        if (event.type === undefined) {
            // On a fatal error the sidecar writes one {"event": "error", ...} line (its
            // non-repl format) as it exits; the exit event follows.
            this.log(`repl: ${line.slice(0, 500)}`);
            return;
        }
        if ((event.type === 'completions' || event.type === 'is_complete') && typeof event.id === 'number') {
            const resolve = this.waiting.get(event.id);
            this.waiting.delete(event.id);
            resolve?.(event);
            return;
        }
        this.onEvent(event as ReplEvent);
    }

    private send(request: object): void {
        if (!this.closed) {
            this.proc.write(JSON.stringify(request));
        }
    }

    private request<T>(body: object): Promise<T | undefined> {
        if (this.closed) {
            return Promise.resolve(undefined);
        }
        const id = this.nextId++;
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                this.waiting.delete(id);
                resolve(undefined);
            }, REQUEST_TIMEOUT_MS);
            this.waiting.set(id, (value) => {
                clearTimeout(timer);
                resolve(value as T | undefined);
            });
            this.send({ ...body, id });
        });
    }

    get isClosed(): boolean {
        return this.closed;
    }

    /** `location`: where the code came from in a file, for Ark's breakpoints. */
    execute(code: string, location?: CodeLocation): void {
        this.send(location ? { type: 'execute', code, location } : { type: 'execute', code });
    }

    inputReply(value: string): void {
        this.send({ type: 'input_reply', value });
    }

    interrupt(): void {
        this.send({ type: 'interrupt' });
    }

    /** `cursor` and the items' start/end are UTF-16 offsets. */
    async complete(code: string, cursor: number): Promise<CompletionItem[]> {
        const reply = await this.request<{ items?: Array<{ value: string; description?: string | null; start: number; end: number }> }>({
            type: 'complete',
            code,
            cursor: utf16ToByte(code, cursor),
        });
        return (reply?.items ?? []).map((item) => ({
            value: item.value,
            description: item.description,
            start: byteToUtf16(code, item.start),
            end: byteToUtf16(code, item.end),
        }));
    }

    /** Whether R would run `code` as it is; true if the sidecar doesn't answer. */
    async isComplete(code: string): Promise<boolean> {
        const reply = await this.request<{ complete?: boolean }>({ type: 'is_complete', code });
        return reply?.complete ?? true;
    }

    /** Stops the process; R keeps running. */
    dispose(): void {
        this.send({ type: 'exit' });
        const proc = this.proc;
        setTimeout(() => proc.kill(), 1000);
    }
}
