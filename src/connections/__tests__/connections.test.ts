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
import { ConnectionsService, ConnectionsTransport } from '../connectionsService';
import { dbplyrCode, hostLabel, selectSql } from '../connectionsTree';

/** A sidecar stand-in: the test fires its events and reads what was sent. */
function fakeTransport() {
    const open = new vscode.EventEmitter<{ commId: string; data: unknown }>();
    const close = new vscode.EventEmitter<{ commId: string }>();
    const message = new vscode.EventEmitter<{ commId: string; data: unknown }>();
    const start = new vscode.EventEmitter<void>();
    const death = new vscode.EventEmitter<void>();
    const sent: Array<{ commId: string; data: Record<string, unknown> }> = [];
    const closed: string[] = [];
    const transport: ConnectionsTransport = {
        onDidOpenConnectionsComm: open.event,
        onDidClosePlotComm: close.event,
        onDidReceiveCommMessage: message.event,
        onDidStart: start.event,
        onDidDetectKernelDeath: death.event,
        sendCommMessage: (commId, data) => sent.push({ commId, data: data as Record<string, unknown> }),
        sendCommClose: (commId) => closed.push(commId),
    };
    return { transport, open, close, message, start, death, sent, closed };
}

const metadata = { name: 'con', language_id: 'r', host: 'con: me@db:5432/prod', type: 'PostgreSQL', code: '# con' };

describe('ConnectionsService', () => {
    test('a connection Ark opens is listed, and gone when Ark closes it', () => {
        const t = fakeTransport();
        const s = new ConnectionsService(t.transport);
        let changes = 0;
        s.onDidChange(() => changes++);
        t.open.fire({ commId: 'c1', data: metadata });
        expect(s.list()).toEqual([
            { commId: 'c1', name: 'con', host: 'con: me@db:5432/prod', type: 'PostgreSQL', code: '# con' },
        ]);
        t.close.fire({ commId: 'c1' });
        expect(s.list()).toEqual([]);
        expect(changes).toBe(2);
    });

    test('requests are answered by id, with the result', async () => {
        const t = fakeTransport();
        const s = new ConnectionsService(t.transport);
        t.open.fire({ commId: 'c1', data: metadata });
        const objects = s.listObjects('c1', [{ name: 'sales', kind: 'schema' }]);
        const req = t.sent[0];
        expect(req.commId).toBe('c1');
        expect(req.data).toMatchObject({ jsonrpc: '2.0', method: 'list_objects', params: { path: [{ name: 'sales', kind: 'schema' }] } });
        t.message.fire({
            commId: 'c1',
            data: { method: 'ListObjectsReply', id: req.data.id, result: [{ name: 'orders', kind: 'table' }] },
        });
        await expect(objects).resolves.toEqual([{ name: 'orders', kind: 'table' }]);
    });

    test('a reply without an id goes to the oldest request it answers on that comm', async () => {
        const t = fakeTransport();
        const s = new ConnectionsService(t.transport);
        t.open.fire({ commId: 'c1', data: metadata });
        t.open.fire({ commId: 'c2', data: { ...metadata, name: 'other' } });
        const other = s.listFields('c2', []);
        const fields = s.listFields('c1', []);
        const data = s.containsData('c1', []);
        t.message.fire({ commId: 'c1', data: { method: 'ContainsDataReply', result: true } });
        t.message.fire({ commId: 'c1', data: { method: 'ListFieldsReply', result: [{ name: 'id', dtype: 'integer' }] } });
        await expect(data).resolves.toBe(true);
        await expect(fields).resolves.toEqual([{ name: 'id', dtype: 'integer' }]);
        t.message.fire({ commId: 'c2', data: { method: 'ListFieldsReply', result: [] } });
        await expect(other).resolves.toEqual([]);
    });

    test("R's error is the request's error", async () => {
        const t = fakeTransport();
        const s = new ConnectionsService(t.transport);
        t.open.fire({ commId: 'c1', data: metadata });
        const p = s.listObjects('c1', []);
        t.message.fire({ commId: 'c1', data: { id: t.sent[0].data.id, error: { code: -32603, message: 'permission denied' } } });
        await expect(p).rejects.toThrow('permission denied');
    });

    test('a connection announced at reattach (no data) asks for its metadata', async () => {
        const t = fakeTransport();
        const s = new ConnectionsService(t.transport);
        t.open.fire({ commId: 'c9', data: undefined });
        expect(s.list()).toEqual([]);
        const req = t.sent[0];
        expect(req.data).toMatchObject({ method: 'get_metadata', params: { comm_id: 'c9' } });
        t.message.fire({ commId: 'c9', data: { method: 'GetMetadataReply', id: req.data.id, result: metadata } });
        await Promise.resolve();
        expect(s.get('c9')).toMatchObject({ name: 'con', type: 'PostgreSQL', host: 'con: me@db:5432/prod' });
    });

    test("a comm announced at reattach that never answers (closed, though Ark still lists it) isn't shown", async () => {
        vi.useFakeTimers();
        try {
            const t = fakeTransport();
            const s = new ConnectionsService(t.transport, () => undefined, 120_000, 1000);
            let changes = 0;
            s.onDidChange(() => changes++);
            t.open.fire({ commId: 'dead', data: undefined });
            expect(s.list()).toEqual([]);
            await vi.advanceTimersByTimeAsync(1001);
            expect(s.list()).toEqual([]);
            expect(changes).toBe(0);
            // Announced again later (another reattach): asked again.
            t.open.fire({ commId: 'dead', data: undefined });
            expect(t.sent.filter((m) => m.data.method === 'get_metadata')).toHaveLength(2);
        } finally {
            vi.useRealTimers();
        }
    });

    test('Disconnect closes the comm (Ark then disconnects) and drops the connection', () => {
        const t = fakeTransport();
        const s = new ConnectionsService(t.transport);
        t.open.fire({ commId: 'c1', data: metadata });
        s.disconnect('c1');
        expect(t.closed).toEqual(['c1']);
        expect(s.list()).toEqual([]);
    });

    test('pending requests fail when their connection closes or the session changes', async () => {
        const t = fakeTransport();
        const s = new ConnectionsService(t.transport);
        t.open.fire({ commId: 'c1', data: metadata });
        t.open.fire({ commId: 'c2', data: metadata });
        const a = s.listObjects('c1', []);
        const b = s.listObjects('c2', []);
        t.close.fire({ commId: 'c1' });
        await expect(a).rejects.toThrow('closed');
        t.start.fire();
        await expect(b).rejects.toThrow('session changed');
        expect(s.list()).toEqual([]);
    });

    test('a request with no answer times out', async () => {
        vi.useFakeTimers();
        try {
            const t = fakeTransport();
            const s = new ConnectionsService(t.transport, () => undefined, 1000);
            t.open.fire({ commId: 'c1', data: metadata });
            const p = s.listObjects('c1', []);
            vi.advanceTimersByTime(1001);
            await expect(p).rejects.toThrow('No answer from R');
        } finally {
            vi.useRealTimers();
        }
    });

    test("messages on other comms aren't taken as replies", async () => {
        const t = fakeTransport();
        const s = new ConnectionsService(t.transport);
        t.open.fire({ commId: 'c1', data: metadata });
        let done = false;
        const p = s.containsData('c1', []).then((v) => {
            done = true;
            return v;
        });
        t.message.fire({ commId: 'variables', data: { method: 'ContainsDataReply', result: true } });
        await Promise.resolve();
        expect(done).toBe(false);
        t.message.fire({ commId: 'c1', data: { method: 'ContainsDataReply', result: false } });
        await expect(p).resolves.toBe(false);
    });
});

describe('connection tree helpers', () => {
    test('the host without the variable name krarkode puts in front', () => {
        expect(hostLabel({ commId: 'c', name: 'con', host: 'con: me@db:5432/prod' })).toBe('me@db:5432/prod');
        expect(hostLabel({ commId: 'c', name: 'odbc', host: 'dsn=prod' })).toBe('dsn=prod');
    });

    test('dbplyr code reads a table through the variable, the schema as an Id', () => {
        expect(dbplyrCode('con', [{ name: 'sales', kind: 'schema' }, { name: 'orders', kind: 'table' }])).toBe(
            'dplyr::tbl(con, DBI::Id(schema = "sales", table = "orders"))',
        );
        expect(dbplyrCode('duck', [{ name: 'cars', kind: 'table' }])).toBe('dplyr::tbl(duck, "cars")');
        expect(dbplyrCode('con', [{ name: 'S', kind: 'schema' }, { name: 'a "b"', kind: 'view' }])).toBe(
            'dplyr::tbl(con, DBI::Id(schema = "S", table = "a \\"b\\""))',
        );
    });

    test('SELECT quotes names as identifiers, leaving out catalogs', () => {
        expect(selectSql([{ name: 'sales', kind: 'schema' }, { name: 'orders', kind: 'table' }])).toBe(
            'SELECT * FROM "sales"."orders"',
        );
        expect(
            selectSql([{ name: 'db', kind: 'catalog' }, { name: 'dbo', kind: 'schema' }, { name: 'x"y', kind: 'table' }]),
        ).toBe('SELECT * FROM "dbo"."x""y"');
    });
});
