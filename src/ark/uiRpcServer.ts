/**
 * The Unix socket where consoles pass on the kernel's front-end requests
 * (`vscode-r-ark-sidecar console --ui-rpc-socket <path>`, ark-sidecar's ui_rpc.rs):
 * one JSON request per line in, one JSON reply per line out (uiRpc.ts). A line
 * {"cancel": id} says R no longer waits for request id (an interrupt): its input box
 * closes.
 *
 * The socket lives in a directory only this user can enter, so only this user's
 * processes can connect. The newest server names its socket in `current` there: a
 * console that outlives its window (a browser reload restarts the extension host,
 * but the console's terminal survives) reconnects to that one.
 */
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { answerUiRpcLine, UiHost } from './uiRpc';

/** ark-sidecar's ui_rpc.rs CURRENT_FILE. */
export const CURRENT_FILE = 'current';

/** The id in a {"cancel": id} line, else undefined. */
export function cancelOf(line: string): number | undefined {
    try {
        const message = JSON.parse(line);
        return typeof message?.cancel === 'number' ? message.cancel : undefined;
    } catch {
        return undefined;
    }
}

function idOf(line: string): number | undefined {
    try {
        const message = JSON.parse(line);
        return typeof message?.id === 'number' ? message.id : undefined;
    } catch {
        return undefined;
    }
}

export class UiRpcServer {
    private readonly server: net.Server;
    private readonly sockets = new Set<net.Socket>();

    private constructor(
        readonly socketPath: string,
        private readonly host: UiHost,
        private readonly log: (message: string) => void,
    ) {
        this.server = net.createServer((socket) => this.serve(socket));
    }

    /** Starts listening; `dir` defaults to a per-user directory in the temp folder. */
    static async start(host: UiHost, log: (message: string) => void, dir?: string): Promise<UiRpcServer> {
        // process.getuid, not os.userInfo: a container user may have no passwd entry.
        const uid = process.getuid?.() ?? -1;
        const base = dir ?? path.join(os.tmpdir(), `krarkode-${uid}`);
        fs.mkdirSync(base, { recursive: true, mode: 0o700 });
        const stat = fs.statSync(base);
        if (stat.uid !== uid || (stat.mode & 0o077) !== 0) {
            // Someone else's, or open to others: don't put the socket there.
            throw new Error(`Refusing UI RPC socket directory ${base}: not private to this user`);
        }
        const socketPath = path.join(base, `ui-rpc-${process.pid}-${Math.random().toString(36).slice(2, 10)}.sock`);
        const server = new UiRpcServer(socketPath, host, log);
        await new Promise<void>((resolve, reject) => {
            server.server.once('error', reject);
            server.server.listen(socketPath, () => {
                server.server.off('error', reject);
                resolve();
            });
        });
        server.writeCurrent();
        return server;
    }

    private get currentFile(): string {
        return path.join(path.dirname(this.socketPath), CURRENT_FILE);
    }

    /** Names this socket in `current`, atomically (a console may be reading it). */
    private writeCurrent(): void {
        const tmp = `${this.currentFile}.${process.pid}.tmp`;
        try {
            fs.writeFileSync(tmp, this.socketPath, { mode: 0o600 });
            fs.renameSync(tmp, this.currentFile);
        } catch (err) {
            this.log(`UI RPC: couldn't write ${this.currentFile}: ${err instanceof Error ? err.message : err}`);
        }
    }

    private serve(socket: net.Socket): void {
        this.sockets.add(socket);
        socket.setEncoding('utf8');
        let buffered = '';
        // This connection's requests still being answered, to cancel.
        const running = new Map<number, AbortController>();
        socket.on('data', (chunk: string) => {
            buffered += chunk;
            let newline: number;
            while ((newline = buffered.indexOf('\n')) >= 0) {
                const line = buffered.slice(0, newline);
                buffered = buffered.slice(newline + 1);
                const cancelId = cancelOf(line);
                if (cancelId !== undefined) {
                    running.get(cancelId)?.abort();
                    continue;
                }
                const id = idOf(line);
                const controller = new AbortController();
                if (id !== undefined) {
                    running.set(id, controller);
                }
                // Requests are answered as they complete; the console matches by id.
                void answerUiRpcLine(line, this.host, controller.signal).then((reply) => {
                    if (id !== undefined && running.get(id) === controller) {
                        running.delete(id);
                    }
                    if (reply !== undefined && !socket.destroyed) {
                        socket.write(reply + '\n');
                    } else if (reply === undefined) {
                        this.log('UI RPC: ignored a malformed request line');
                    }
                });
            }
        });
        socket.on('close', () => {
            this.sockets.delete(socket);
            // The console has gone: nobody waits for these answers.
            for (const controller of running.values()) {
                controller.abort();
            }
            running.clear();
        });
        socket.on('error', (err) => this.log(`UI RPC: connection error: ${err.message}`));
    }

    dispose(): void {
        for (const socket of this.sockets) {
            socket.destroy();
        }
        this.server.close();
        try {
            fs.unlinkSync(this.socketPath);
        } catch {
            // Already gone.
        }
        try {
            // Only if it still names this socket: a newer window's stays.
            if (fs.readFileSync(this.currentFile, 'utf8').trim() === this.socketPath) {
                fs.unlinkSync(this.currentFile);
            }
        } catch {
            // None.
        }
    }
}
