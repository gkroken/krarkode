import * as crypto from 'crypto';
import * as vscode from 'vscode';

// Positron's connections comm (target "positron.connection"), as Ark speaks it: one comm per
// open connection, opened by the kernel when a connection is registered with its
// connectionObserver (odbc does this itself; krarkode's connections.R does it for any
// DBI connection in the global environment), closed by the kernel when the connection
// closes. The frontend asks the comm what it holds: list_objects, list_fields,
// contains_data, preview_object (Ark opens the rows in the Data Explorer, through
// View()), get_metadata. Closing the comm from the frontend disconnects.

export interface ObjectSchema {
    name: string;
    kind: string;
}

export interface FieldSchema {
    name: string;
    dtype: string;
}

export interface ConnectionInfo {
    commId: string;
    /** As R knows it: for krarkode's, the variable's name. */
    name: string;
    host?: string;
    type?: string;
    code?: string;
    /** Announced at reattach, its metadata not yet in: not listed. */
    pending?: boolean;
}

/** What the service needs of the sidecar (ArkSidecarManager has it). */
export interface ConnectionsTransport {
    onDidOpenConnectionsComm: vscode.Event<{ commId: string; data: unknown }>;
    onDidClosePlotComm: vscode.Event<{ commId: string }>;
    onDidReceiveCommMessage: vscode.Event<{ commId: string; data: unknown }>;
    onDidStart: vscode.Event<void>;
    onDidDetectKernelDeath: vscode.Event<void>;
    sendCommMessage(commId: string, data: unknown): void;
    sendCommClose(commId: string, data?: unknown): void;
}

type Pending = {
    commId: string;
    method: string;
    resolve: (value: unknown) => void;
    reject: (reason: Error) => void;
    timer: ReturnType<typeof setTimeout>;
};

// Ark answers with the reply's name ("ListObjectsReply"), and the sidecar adds the
// request's id when it can.
const REPLY_METHOD: Record<string, string> = {
    list_objects: 'ListObjectsReply',
    list_fields: 'ListFieldsReply',
    contains_data: 'ContainsDataReply',
    get_icon: 'GetIconReply',
    preview_object: 'PreviewObjectReply',
    get_metadata: 'GetMetadataReply',
};

export const RPC_TIMEOUT_MS = 120_000;
/** How long a connection announced at reattach has to answer get_metadata. */
export const METADATA_TIMEOUT_MS = 15_000;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function str(value: unknown): string | undefined {
    return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export class ConnectionsService implements vscode.Disposable {
    private readonly connections = new Map<string, ConnectionInfo>();
    private readonly pending = new Map<string, Pending>();
    private readonly disposables: vscode.Disposable[] = [];
    private readonly _onDidChange = new vscode.EventEmitter<void>();
    /** A connection opened, closed or was renamed; or the session changed. */
    public readonly onDidChange = this._onDidChange.event;
    private readonly _onDidUpdate = new vscode.EventEmitter<string>();
    /** The kernel says a connection's contents changed (its comm id). */
    public readonly onDidUpdate = this._onDidUpdate.event;

    constructor(
        private readonly transport: ConnectionsTransport,
        private readonly log: (message: string) => void = () => {},
        private readonly timeoutMs = RPC_TIMEOUT_MS,
        private readonly metadataTimeoutMs = METADATA_TIMEOUT_MS,
    ) {
        this.disposables.push(
            transport.onDidOpenConnectionsComm((e) => this.opened(e.commId, e.data)),
            transport.onDidClosePlotComm((e) => this.closed(e.commId)),
            transport.onDidReceiveCommMessage((e) => {
                if (this.connections.has(e.commId)) {
                    this.received(e.commId, e.data);
                }
            }),
            // Another session (or the same one, reattached): its connections are
            // announced again by the sidecar (comm_info), so start empty.
            transport.onDidStart(() => this.clear('sidecar started')),
            transport.onDidDetectKernelDeath(() => this.clear('kernel died')),
        );
    }

    dispose(): void {
        this.clear('disposed');
        this._onDidChange.dispose();
        this._onDidUpdate.dispose();
        for (const d of this.disposables) {
            d.dispose();
        }
    }

    list(): ConnectionInfo[] {
        return [...this.connections.values()].filter((c) => !c.pending);
    }

    get(commId: string): ConnectionInfo | undefined {
        const info = this.connections.get(commId);
        return info?.pending ? undefined : info;
    }

    listObjects(commId: string, path: ObjectSchema[]): Promise<ObjectSchema[]> {
        return this.rpc(commId, 'list_objects', { path }).then((result) =>
            Array.isArray(result)
                ? result.filter(isRecord).map((o) => ({ name: String(o.name ?? ''), kind: String(o.kind ?? '') }))
                : [],
        );
    }

    listFields(commId: string, path: ObjectSchema[]): Promise<FieldSchema[]> {
        return this.rpc(commId, 'list_fields', { path }).then((result) =>
            Array.isArray(result)
                ? result.filter(isRecord).map((f) => ({ name: String(f.name ?? ''), dtype: String(f.dtype ?? '') }))
                : [],
        );
    }

    containsData(commId: string, path: ObjectSchema[]): Promise<boolean> {
        return this.rpc(commId, 'contains_data', { path }).then((result) => result === true);
    }

    /** Ark opens the object's first 1000 rows in the Data Explorer. */
    async previewObject(commId: string, path: ObjectSchema[]): Promise<void> {
        await this.rpc(commId, 'preview_object', { path });
    }

    /** Disconnects: Ark calls the connection's disconnect when its comm is closed. */
    disconnect(commId: string): void {
        if (!this.get(commId)) {
            return;
        }
        this.transport.sendCommClose(commId, {});
        this.closed(commId);
    }

    private opened(commId: string, data: unknown): void {
        const d = isRecord(data) ? data : {};
        const name = str(d.name);
        if (name) {
            this.connections.set(commId, { commId, name, host: str(d.host), type: str(d.type), code: str(d.code) });
            this.log(`Connection opened: ${commId} ${name}`);
            this._onDidChange.fire();
            return;
        }
        // Announced at reattach (comm_info), with no metadata. Ark's comm_info also lists
        // connection comms it has closed, which never answer, so it's listed only once
        // get_metadata answers, and dropped if it doesn't.
        if (this.connections.has(commId)) {
            return;
        }
        this.connections.set(commId, { commId, name: 'connection', pending: true });
        this.log(`Connection announced: ${commId}, asking for its metadata`);
        this.rpc(commId, 'get_metadata', { comm_id: commId }, this.metadataTimeoutMs)
            .then((m) => {
                const info = this.connections.get(commId);
                const mName = isRecord(m) ? str(m.name) : undefined;
                if (!info || !isRecord(m) || !mName) {
                    this.drop(commId, 'no name in its metadata');
                    return;
                }
                info.name = mName;
                info.host = str(m.host);
                info.type = str(m.type);
                info.code = str(m.code);
                info.pending = false;
                this.log(`Connection opened: ${commId} ${mName}`);
                this._onDidChange.fire();
            })
            .catch((err: Error) => this.drop(commId, err.message));
    }

    /** Forgets a connection that was never listed. */
    private drop(commId: string, why: string): void {
        if (this.connections.get(commId)?.pending) {
            this.connections.delete(commId);
            this.log(`Connection ${commId} left out: ${why}`);
        }
    }

    private closed(commId: string): void {
        const info = this.connections.get(commId);
        if (!info) {
            return;
        }
        this.connections.delete(commId);
        for (const [id, p] of this.pending) {
            if (p.commId === commId) {
                this.settle(id)?.reject(new Error('The connection was closed.'));
            }
        }
        this.log(`Connection closed: ${commId}`);
        if (!info.pending) {
            this._onDidChange.fire();
        }
    }

    private clear(why: string): void {
        if (this.connections.size === 0 && this.pending.size === 0) {
            return;
        }
        for (const id of [...this.pending.keys()]) {
            this.settle(id)?.reject(new Error(`The session changed (${why}).`));
        }
        this.connections.clear();
        this._onDidChange.fire();
    }

    private rpc(
        commId: string,
        method: string,
        params: Record<string, unknown>,
        timeoutMs = this.timeoutMs,
    ): Promise<unknown> {
        if (!this.connections.has(commId)) {
            return Promise.reject(new Error('The connection is closed.'));
        }
        const id = crypto.randomUUID();
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.settle(id)?.reject(new Error(`No answer from R to ${method} in ${timeoutMs / 1000} s.`));
            }, timeoutMs);
            this.pending.set(id, { commId, method, resolve, reject, timer });
            this.transport.sendCommMessage(commId, { jsonrpc: '2.0', id, method, params });
        });
    }

    private settle(id: string): Pending | undefined {
        const p = this.pending.get(id);
        if (p) {
            clearTimeout(p.timer);
            this.pending.delete(id);
        }
        return p;
    }

    private received(commId: string, data: unknown): void {
        if (!isRecord(data)) {
            return;
        }
        const method = str(data.method);
        if (method === 'update') {
            this._onDidUpdate.fire(commId);
            return;
        }
        if (method === 'focus') {
            return;
        }
        // The reply to which request: by id, else the oldest request on this comm whose
        // reply has this name.
        let id = str(data.id);
        if (!id || !this.pending.has(id)) {
            id = [...this.pending.entries()].find(
                ([, p]) => p.commId === commId && method !== undefined && REPLY_METHOD[p.method] === method,
            )?.[0];
        }
        if (!id) {
            return;
        }
        const p = this.settle(id);
        if (!p) {
            return;
        }
        if (isRecord(data.error)) {
            p.reject(new Error(str(data.error.message) ?? 'R reported an error.'));
            return;
        }
        p.resolve(data.result);
    }
}
