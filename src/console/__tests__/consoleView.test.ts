import { describe, expect, test, vi } from 'vitest';

vi.mock('vscode', () => ({
    commands: { executeCommand: vi.fn() },
    Uri: { joinPath: vi.fn() },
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
