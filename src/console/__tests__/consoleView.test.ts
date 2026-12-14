import { describe, expect, test, vi } from 'vitest';

// editor.* settings by language, for the Console's auto-closing pairs.
const editorSettings: Record<string, Record<string, unknown>> = {};
vi.mock('vscode', () => ({
    commands: { executeCommand: vi.fn() },
    Uri: { joinPath: vi.fn() },
    workspace: {
        getConfiguration: vi.fn((_section: string, scope?: { languageId?: string }) => ({
            get: (key: string) => editorSettings[scope?.languageId ?? '']?.[key],
        })),
        onDidChangeConfiguration: vi.fn(() => ({ dispose: vi.fn() })),
    },
}));

const spawnRepl = vi.fn();
vi.mock('../replClient', () => ({
    spawnRepl: (...args: unknown[]) => {
        spawnRepl(...args);
        return { write: vi.fn(), onLine: vi.fn(), onExit: vi.fn(), kill: vi.fn() };
    },
    ReplClient: class {
        isClosed = false;
    },
}));

import { ConsoleHost, ConsoleView } from '../consoleView';

function view(sessions: string[], active: string | undefined) {
    const host = {
        sessions: vi.fn(async () => sessions.map((id) => ({ id, label: id }))),
        activeName: vi.fn(() => active),
        activate: vi.fn(async () => undefined),
    } as unknown as ConsoleHost;
    const context = { workspaceState: { get: vi.fn(), update: vi.fn() } } as any;
    const v = new ConsoleView(context, host);
    const attach = vi.spyOn(v, 'attach').mockResolvedValue(undefined);
    vi.spyOn(v as any, 'post').mockImplementation(() => undefined);
    return { v, host, attach, ready: () => (v as any).handle({ type: 'ready' }) };
}

describe('ConsoleView after a window reload', () => {
    test('shows the active session, which still runs', async () => {
        const { host, attach, ready } = view(['R', 'R-2'], 'R-2');
        await ready();
        expect(attach).toHaveBeenCalledWith('R-2', { reveal: false });
        expect(host.activate).not.toHaveBeenCalled();
    });

    test('with no active session, shows the only one running and makes it active', async () => {
        const { host, attach, ready } = view(['R'], undefined);
        await ready();
        expect(host.activate).toHaveBeenCalledWith('R');
        expect(attach).toHaveBeenCalledWith('R', { reveal: false });
    });

    test('with several and none active, lets the user pick', async () => {
        const { attach, ready } = view(['R', 'R-2'], undefined);
        await ready();
        expect(attach).not.toHaveBeenCalled();
    });

    test('follows a session made active elsewhere when it shows none', async () => {
        const { v, attach, ready } = view(['R', 'R-2'], undefined);
        await ready();
        await v.follow('R-2');
        expect(attach).toHaveBeenCalledWith('R-2', { reveal: false });
    });
});

describe('ConsoleView starting a Python session', () => {
    test('runs the sidecar in Python mode, though the picker has not listed the session yet', async () => {
        const host = {
            sessions: vi.fn(async () => [{ id: 'Python', label: 'Python', language: 'python' }]),
            connectionFile: vi.fn(async () => '/tmp/c.json'),
            sidecarPath: vi.fn(() => '/sidecar'),
            uiRpcSocket: vi.fn(async () => undefined),
            sidecarEnv: vi.fn(() => ({})),
            log: vi.fn(),
        } as unknown as ConsoleHost;
        const v = new ConsoleView({ workspaceState: { get: vi.fn(), update: vi.fn() } } as any, host);
        const session = { name: 'Python', attach: vi.fn(), info: vi.fn() };
        await (v as any).connect(session);
        expect(spawnRepl.mock.calls[0][3]).toBe('python');
    });
});

describe("ConsoleView's auto-closing pairs", () => {
    test("follow VS Code's editor settings for the active session's language", () => {
        editorSettings.r = { autoClosingBrackets: 'never', autoClosingQuotes: 'bogus' };
        const v = new ConsoleView({ workspaceState: { get: vi.fn(), update: vi.fn() } } as any, {} as ConsoleHost);
        const post = vi.spyOn(v as any, 'post').mockImplementation(() => undefined);
        (v as any).sendState();
        expect((post.mock.calls[0][0] as { pairs: unknown }).pairs).toEqual({
            brackets: 'never',
            quotes: 'languageDefined',
            surround: 'languageDefined',
            deletePair: 'auto',
        });
        delete editorSettings.r;
    });
});
