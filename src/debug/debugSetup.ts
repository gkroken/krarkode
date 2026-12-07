import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import * as vscode from 'vscode';
import { getLogger, LogCategory } from '../logging/logger';
import { ArkDebugBridge, DebugTransport, RBreakpoint } from './arkDebugBridge';

/** VS Code's enabled source breakpoints in R files on disk, as the bridge sends them. */
export function rBreakpoints(all: readonly vscode.Breakpoint[]): RBreakpoint[] {
    const out: RBreakpoint[] = [];
    for (const bp of all) {
        if (!(bp instanceof vscode.SourceBreakpoint) || !bp.enabled) {
            continue;
        }
        const uri = bp.location.uri;
        if (uri.scheme !== 'file' || !/\.r$/i.test(uri.fsPath)) {
            continue;
        }
        out.push({
            path: uri.fsPath,
            line: bp.location.range.start.line + 1,
            ...(bp.condition ? { condition: bp.condition } : {}),
            ...(bp.logMessage ? { logMessage: bp.logMessage } : {}),
        });
    }
    return out;
}

/** DAP traffic goes to the log when krarkode.logging.runtime is trace. */
const traceOn = () => vscode.workspace.getConfiguration('krarkode.logging').get<string>('runtime') === 'trace';

/** The debugger's bridge and VS Code's side of it: the `ark` debug type. */
export function registerDebugger(
    transport: DebugTransport,
    isR: () => boolean,
    execute: (code: string) => void,
    storageDir: string,
): { bridge: ArkDebugBridge; disposables: vscode.Disposable[] } {
    // In a file on the server: code-server keeps an extension's Memento state in the
    // browser, so another browser (or a private window) wouldn't have it.
    const filtersFile = path.join(storageDir, 'debug-exception-filters.json');
    const log = getLogger().createChannel('runtime', LogCategory.Debug);
    const bridge = new ArkDebugBridge(transport, {
        isR,
        connect: (port) => net.createConnection({ host: '127.0.0.1', port }),
        // The Run and Debug view (call stack, variables, watch) opens with it, as RStudio's
        // Environment pane follows the function R stopped in.
        startUi: async () => {
            const started = await vscode.debug.startDebugging(
                vscode.workspace.workspaceFolders?.[0],
                { type: 'ark', request: 'attach', name: 'R' },
                { suppressSaveBeforeStart: true },
            );
            if (started) {
                void vscode.commands.executeCommand('workbench.view.debug');
            }
            return started;
        },
        execute,
        breakpoints: () => rBreakpoints(vscode.debug.breakpoints),
        exceptionFilters: {
            get: () => {
                try {
                    const v: unknown = JSON.parse(fs.readFileSync(filtersFile, 'utf8'));
                    return Array.isArray(v) ? v.filter((f): f is string => typeof f === 'string') : [];
                } catch {
                    return [];
                }
            },
            set: (filters) => {
                try {
                    fs.mkdirSync(storageDir, { recursive: true });
                    fs.writeFileSync(filtersFile, JSON.stringify(filters));
                } catch (err) {
                    log.appendLine(`Debugger: could not keep the Errors/Warnings choice: ${(err as Error).message}`);
                }
            },
        },
        onDidChangeBreakpoints: vscode.debug.onDidChangeBreakpoints,
        log: (m) => log.appendLine(m),
        trace: (m) => traceOn() && log.appendLine(m),
    });
    return {
        bridge,
        disposables: [
            bridge,
            vscode.debug.registerDebugAdapterTrackerFactory('ark', {
            createDebugAdapterTracker: () => ({
                onDidSendMessage: (m: Record<string, unknown>) =>
                    traceOn() && log.appendLine(`Debugger: to VS Code: ${String(m.type)} ${String(m.command ?? m.event ?? '')}`),
                onWillReceiveMessage: (m: Record<string, unknown>) =>
                    traceOn() && log.appendLine(`Debugger: from VS Code: ${String(m.type)} ${String(m.command ?? '')} seq=${String(m.seq)}`),
            }),
        }),
        vscode.debug.registerDebugAdapterDescriptorFactory('ark', {
                createDebugAdapterDescriptor: () => new vscode.DebugAdapterInlineImplementation(bridge.createAdapter()),
            }),
        ],
    };
}
