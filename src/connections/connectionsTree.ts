import * as vscode from 'vscode';
import { ConnectionInfo, ConnectionsService, FieldSchema, ObjectSchema } from './connectionsService';

// The Connections view in the Session side bar: each open connection, its schemas,
// tables and views (fetched when opened), and a table's columns. Preview opens a
// table's first rows in the Data Explorer; code to read a table can be copied.

export type ConnectionNode =
    | { type: 'connection'; info: ConnectionInfo }
    | { type: 'object'; commId: string; path: ObjectSchema[]; data: boolean }
    | { type: 'field'; commId: string; field: FieldSchema }
    | { type: 'message'; text: string; error?: boolean };

/** Kinds known to hold rows, so no contains_data round trip is needed for them. */
const DATA_KINDS = new Set(['table', 'view']);

const ICONS: Record<string, string> = {
    schema: 'symbol-namespace',
    catalog: 'library',
    database: 'database',
    table: 'table',
    view: 'eye',
};

/** The host as krarkode's R side writes it ("con: user@host/db"), without the name. */
export function hostLabel(info: ConnectionInfo): string {
    const host = info.host ?? '';
    const prefix = `${info.name}: `;
    return host.startsWith(prefix) ? host.slice(prefix.length) : host;
}

/** R code that reads the object with dbplyr, through the connection's variable. */
export function dbplyrCode(variable: string, path: ObjectSchema[]): string {
    const table = path[path.length - 1]?.name ?? '';
    const schema = path.length > 1 ? path[path.length - 2].name : undefined;
    const q = (s: string) => JSON.stringify(s);
    return schema === undefined
        ? `dplyr::tbl(${variable}, ${q(table)})`
        : `dplyr::tbl(${variable}, DBI::Id(schema = ${q(schema)}, table = ${q(table)}))`;
}

/** SELECT * from the object, names quoted as SQL identifiers. */
export function selectSql(path: ObjectSchema[]): string {
    const names = path.slice(-2).filter((o) => o.kind !== 'catalog' && o.kind !== 'database');
    const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
    return `SELECT * FROM ${names.map((o) => ident(o.name)).join('.')}`;
}

export class ConnectionsTreeProvider implements vscode.TreeDataProvider<ConnectionNode>, vscode.Disposable {
    private readonly _onDidChangeTreeData = new vscode.EventEmitter<ConnectionNode | undefined>();
    readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
    private readonly disposables: vscode.Disposable[] = [];

    constructor(private readonly service: ConnectionsService) {
        this.disposables.push(
            service.onDidChange(() => this.refresh()),
            service.onDidUpdate(() => this.refresh()),
        );
    }

    dispose(): void {
        this._onDidChangeTreeData.dispose();
        for (const d of this.disposables) {
            d.dispose();
        }
    }

    refresh(): void {
        this._onDidChangeTreeData.fire(undefined);
    }

    getTreeItem(node: ConnectionNode): vscode.TreeItem {
        switch (node.type) {
            case 'connection': {
                const item = new vscode.TreeItem(node.info.name, vscode.TreeItemCollapsibleState.Collapsed);
                item.id = node.info.commId;
                item.description = hostLabel(node.info);
                item.tooltip = [node.info.type, hostLabel(node.info)].filter(Boolean).join(' · ');
                item.iconPath = new vscode.ThemeIcon('database');
                item.contextValue = 'krarkodeConnection';
                return item;
            }
            case 'object': {
                const leaf = node.path[node.path.length - 1];
                const item = new vscode.TreeItem(leaf.name, vscode.TreeItemCollapsibleState.Collapsed);
                item.id = `${node.commId}/${node.path.map((o) => `${o.kind}:${o.name}`).join('/')}`;
                item.description = node.data ? leaf.kind : undefined;
                item.iconPath = new vscode.ThemeIcon(ICONS[leaf.kind] ?? 'folder');
                item.contextValue = node.data ? 'krarkodeConnectionData' : 'krarkodeConnectionObject';
                return item;
            }
            case 'field': {
                const item = new vscode.TreeItem(node.field.name, vscode.TreeItemCollapsibleState.None);
                item.description = node.field.dtype;
                item.iconPath = new vscode.ThemeIcon('symbol-field');
                return item;
            }
            case 'message': {
                const item = new vscode.TreeItem(node.text, vscode.TreeItemCollapsibleState.None);
                item.tooltip = node.text;
                if (node.error) {
                    item.iconPath = new vscode.ThemeIcon('error');
                }
                return item;
            }
        }
    }

    async getChildren(node?: ConnectionNode): Promise<ConnectionNode[]> {
        if (!node) {
            return this.service.list().map((info) => ({ type: 'connection', info }));
        }
        try {
            if (node.type === 'connection') {
                return await this.objects(node.info.commId, []);
            }
            if (node.type === 'object') {
                if (node.data) {
                    const fields = await this.service.listFields(node.commId, node.path);
                    return fields.length
                        ? fields.map((field) => ({ type: 'field', commId: node.commId, field }))
                        : [{ type: 'message', text: 'No columns' }];
                }
                return await this.objects(node.commId, node.path);
            }
        } catch (err) {
            return [{ type: 'message', text: err instanceof Error ? err.message : String(err), error: true }];
        }
        return [];
    }

    private async objects(commId: string, parent: ObjectSchema[]): Promise<ConnectionNode[]> {
        const objects = await this.service.listObjects(commId, parent);
        if (objects.length === 0) {
            return [{ type: 'message', text: parent.length ? 'Empty' : 'Nothing to list' }];
        }
        return Promise.all(
            objects.map(async (o): Promise<ConnectionNode> => {
                const path = [...parent, o];
                const data = DATA_KINDS.has(o.kind) || (await this.service.containsData(commId, path).catch(() => false));
                return { type: 'object', commId, path, data };
            }),
        );
    }
}

/** The view, its commands, and the context key that shows it once a connection opens. */
export function registerConnectionsView(service: ConnectionsService): vscode.Disposable[] {
    const provider = new ConnectionsTreeProvider(service);
    const view = vscode.window.createTreeView('krarkodeConnections', { treeDataProvider: provider, showCollapseAll: true });
    const setContext = () =>
        void vscode.commands.executeCommand('setContext', 'krarkode.connections.any', service.list().length > 0);
    setContext();
    const variable = (commId: string) => service.get(commId)?.name ?? 'con';
    return [
        provider,
        view,
        service.onDidChange(setContext),
        vscode.commands.registerCommand('krarkode.connections.refresh', () => provider.refresh()),
        vscode.commands.registerCommand('krarkode.connections.preview', async (node?: ConnectionNode) => {
            if (node?.type !== 'object') {
                return;
            }
            try {
                await service.previewObject(node.commId, node.path);
            } catch (err) {
                void vscode.window.showErrorMessage(`Preview failed: ${err instanceof Error ? err.message : String(err)}`);
            }
        }),
        vscode.commands.registerCommand('krarkode.connections.copyCode', async (node?: ConnectionNode) => {
            if (node?.type === 'object') {
                await vscode.env.clipboard.writeText(dbplyrCode(variable(node.commId), node.path));
            }
        }),
        vscode.commands.registerCommand('krarkode.connections.copySql', async (node?: ConnectionNode) => {
            if (node?.type === 'object') {
                await vscode.env.clipboard.writeText(selectSql(node.path));
            }
        }),
        vscode.commands.registerCommand('krarkode.connections.disconnect', (node?: ConnectionNode) => {
            if (node?.type === 'connection') {
                service.disconnect(node.info.commId);
            }
        }),
    ];
}
