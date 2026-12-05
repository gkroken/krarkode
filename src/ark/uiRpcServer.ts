/**
 * The Unix socket where consoles pass on the kernel's front-end requests
 * (`vscode-r-ark-sidecar console --ui-rpc-socket <path>`, ark-sidecar's ui_rpc.rs):
 * one JSON request per line in, one JSON reply per line out (uiRpc.ts).
 *
 * The socket lives in a directory only this user can enter, so only this user's
 * processes can connect.
 */
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { answerUiRpcLine, UiHost } from './uiRpc';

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
        return server;
    }

    private serve(socket: net.Socket): void {
        this.sockets.add(socket);
        socket.setEncoding('utf8');
        let buffered = '';
        socket.on('data', (chunk: string) => {
            buffered += chunk;
            let newline: number;
            while ((newline = buffered.indexOf('\n')) >= 0) {
                const line = buffered.slice(0, newline);
                buffered = buffered.slice(newline + 1);
                // Requests are answered as they complete; the console matches by id.
                void answerUiRpcLine(line, this.host).then((reply) => {
                    if (reply !== undefined && !socket.destroyed) {
                        socket.write(reply + '\n');
                    } else if (reply === undefined) {
                        this.log('UI RPC: ignored a malformed request line');
                    }
                });
            }
        });
        socket.on('close', () => this.sockets.delete(socket));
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
    }
}
