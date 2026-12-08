// One notebook's kernel: Ark (R, --session-mode notebook) or ipykernel (Python), started
// as a child of the extension host with a connection file of its own, and the
// sidecar's repl in notebook mode to run cells and send their outputs back as they are
// (Jupyter outputs, images included). The kernel lives as long as the notebook is
// open, as in Positron; it is not one of the Console's sessions.

import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { ReplClient, ReplEvent, spawnRepl } from '../console/replClient';
import type { JupyterOutput } from './outputs';

export interface KernelLaunch {
    language: 'r' | 'python';
    /** The kernel's program and its arguments; {connectionFile} and {dir} are filled in. */
    command: string;
    args: string[];
    env: NodeJS.ProcessEnv;
    cwd: string;
}

/** What the running cell gets from the kernel. */
export interface CellSink {
    executionCount(count: number): void;
    output(output: JupyterOutput): void;
    /** The kernel asks for a line of input (input(), readline()); undefined cancels. */
    input(prompt: string, password: boolean): Promise<string | undefined>;
}

const READY_TIMEOUT_MS = 90_000;

async function freePort(): Promise<number> {
    return await new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const address = server.address();
            const port = address && typeof address !== 'string' ? address.port : 0;
            server.close(() => (port ? resolve(port) : reject(new Error('no free port'))));
        });
    });
}

/**
 * A connection file in a new private folder. Unlike the Console's sessions it has a key:
 * nothing else needs to reach a notebook's kernel, so its messages are signed.
 */
export async function writeConnectionFile(): Promise<{ dir: string; file: string }> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krarkode-notebook-'));
    fs.chmodSync(dir, 0o700);
    const [shell, iopub, stdin, control, hb] = [await freePort(), await freePort(), await freePort(), await freePort(), await freePort()];
    const file = path.join(dir, 'connection.json');
    const payload = {
        shell_port: shell,
        iopub_port: iopub,
        stdin_port: stdin,
        control_port: control,
        hb_port: hb,
        ip: '127.0.0.1',
        key: crypto.randomBytes(32).toString('hex'),
        transport: 'tcp',
        signature_scheme: 'hmac-sha256',
    };
    fs.writeFileSync(file, JSON.stringify(payload), { mode: 0o600 });
    return { dir, file };
}

export class NotebookKernel {
    private client: ReplClient | undefined;
    private kernel: cp.ChildProcess | undefined;
    private running: ((event: ReplEvent) => void) | undefined;
    private queue: Promise<unknown> = Promise.resolve();
    private dead = false;
    /** The user interrupted the running cell (Interrupt, a cancelled cell or input box). */
    private interrupted = false;
    private readonly onDeathListeners: Array<(message: string) => void> = [];
    /** The kernel's version line ("Python 3.12.3", "R version 4.5.1 ..."), once ready. */
    version: string | undefined;

    private constructor(
        private readonly dir: string,
        private readonly log: (message: string) => void,
        /** The kernel's connection file (Variables follows the notebook through it). */
        readonly connectionFile: string,
    ) {}

    static async start(
        launch: KernelLaunch,
        sidecarPath: string,
        sidecarEnv: NodeJS.ProcessEnv,
        log: (message: string) => void,
    ): Promise<NotebookKernel> {
        const { dir, file } = await writeConnectionFile();
        const kernel = new NotebookKernel(dir, log, file);
        const fill = (arg: string) => arg.replace('{connectionFile}', file).replace('{dir}', dir);
        const child = cp.spawn(launch.command, launch.args.map(fill), {
            cwd: launch.cwd,
            env: { ...launch.env, ARK_CONNECTION_FILE: file },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        kernel.kernel = child;
        const kernelLog = (chunk: Buffer) => log(`notebook kernel: ${chunk.toString().trimEnd()}`);
        child.stdout?.on('data', kernelLog);
        child.stderr?.on('data', kernelLog);
        const exited = new Promise<string>((resolve) => {
            child.on('error', (err) => resolve(`The kernel didn't start: ${err.message}`));
            child.on('exit', (code, signal) => resolve(`The kernel exited (${signal ?? `code ${code}`}).`));
        });
        void exited.then((message) => kernel.died(message));

        const ready = new Promise<void>((resolve, reject) => {
            const proc = spawnRepl(sidecarPath, file, undefined, launch.language, sidecarEnv, (line) => log(`notebook sidecar: ${line}`), true);
            kernel.client = new ReplClient(
                proc,
                (event) => {
                    if (event.type === 'ready') {
                        kernel.version = event.version ?? event.r_version ?? undefined;
                        resolve();
                    } else if (event.type === 'exit' || event.type === 'disconnected') {
                        const message = event.type === 'exit' ? 'The connection to the kernel closed.' : event.message;
                        reject(new Error(message));
                        kernel.died(message);
                    }
                    kernel.running?.(event);
                },
                log,
            );
        });
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`The kernel wasn't ready after ${READY_TIMEOUT_MS / 1000} s.`)), READY_TIMEOUT_MS);
        });
        // Each may settle after the race is decided: none of them is left unhandled.
        const failedToStart = exited.then((message) => Promise.reject(new Error(message)));
        for (const p of [ready, timeout, failedToStart]) {
            p.catch(() => undefined);
        }
        try {
            await Promise.race([ready, timeout, failedToStart]);
        } catch (err) {
            kernel.dispose();
            throw err;
        } finally {
            clearTimeout(timer);
        }
        return kernel;
    }

    get alive(): boolean {
        return !this.dead;
    }

    onDeath(listener: (message: string) => void): void {
        this.onDeathListeners.push(listener);
    }

    /** Runs code (after any cell already running): true when it finished without error. */
    execute(code: string, sink: CellSink): Promise<boolean> {
        const run = this.queue.then(() => this.run(code, sink));
        this.queue = run.catch(() => undefined);
        return run;
    }

    private run(code: string, sink: CellSink): Promise<boolean> {
        if (this.dead || !this.client) {
            return Promise.reject(new Error('The kernel is not running.'));
        }
        const client = this.client;
        this.interrupted = false;
        return new Promise<boolean>((resolve, reject) => {
            let failed = false;
            this.running = (event) => {
                switch (event.type) {
                    case 'execution_count':
                        sink.executionCount(event.count);
                        break;
                    case 'cell_output':
                        if (event.output.output_type === 'error') {
                            failed = true;
                        }
                        sink.output(event.output);
                        break;
                    case 'input_request':
                        void sink.input(event.prompt, event.password).then((value) => {
                            if (value === undefined) {
                                this.interrupt();
                            } else {
                                client.inputReply(value);
                            }
                        });
                        break;
                    case 'done':
                        this.running = undefined;
                        // An interrupt fails the cell, so a Run All stops there, whatever
                        // the kernel sent: Python raises KeyboardInterrupt (an error), but
                        // Ark only abandons the statement, writes "\n" to stderr and runs
                        // the rest of the cell (krarkode-6d1439d-F1).
                        if (this.interrupted && !failed) {
                            sink.output({ output_type: 'stream', name: 'stderr', text: 'Interrupted.\n' });
                        }
                        resolve(!failed && !this.interrupted);
                        break;
                    case 'exit':
                    case 'disconnected':
                        this.running = undefined;
                        reject(new Error(event.type === 'disconnected' ? event.message : 'The kernel exited.'));
                        break;
                    default:
                        break;
                }
            };
            client.execute(code);
        });
    }

    interrupt(): void {
        if (this.running) {
            this.interrupted = true;
        }
        this.client?.interrupt();
    }

    private died(message: string): void {
        if (this.dead) {
            return;
        }
        this.dead = true;
        this.log(`notebook kernel: ${message}`);
        this.running?.({ type: 'disconnected', message });
        for (const listener of this.onDeathListeners) {
            listener(message);
        }
        this.dispose();
    }

    dispose(): void {
        this.dead = true;
        this.client?.dispose();
        if (this.kernel && this.kernel.exitCode === null && !this.kernel.killed) {
            this.kernel.kill('SIGTERM');
        }
        fs.rm(this.dir, { recursive: true, force: true }, () => undefined);
    }
}
