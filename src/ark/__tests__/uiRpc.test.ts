import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, test, vi } from 'vitest';
import { answerUiRpcLine, handleUiRpc, RPC_INVALID_PARAMS, RPC_METHOD_NOT_FOUND, UiHost, UiRpcError } from '../uiRpc';
import { CURRENT_FILE, UiRpcServer } from '../uiRpcServer';

function fakeHost(overrides: Partial<UiHost> = {}): UiHost {
    return {
        saveAll: vi.fn(async () => {}),
        hasCommand: vi.fn(async () => false),
        runCommand: vi.fn(async () => {}),
        focusConsole: vi.fn(async () => {}),
        inputBox: vi.fn(async () => undefined),
        question: vi.fn(async () => false),
        dialog: vi.fn(async () => {}),
        newDocument: vi.fn(async () => {}),
        workspaceFolder: vi.fn(() => undefined),
        editorContext: vi.fn(() => undefined),
        modifySelections: vi.fn(async () => {}),
        runCode: vi.fn(async () => {}),
        ...overrides,
    };
}

describe('handleUiRpc', () => {
    test("documentSaveAll's command saves files that have a path", async () => {
        const host = fakeHost();
        await expect(handleUiRpc('execute_command', { command: 'workbench.action.files.saveAllTitled' }, host)).resolves.toBeNull();
        expect(host.saveAll).toHaveBeenCalledWith(true);
    });

    test('a command VS Code has runs; one it lacks is an error, not a hang', async () => {
        const host = fakeHost({ hasCommand: vi.fn(async (id: string) => id === 'editor.action.formatDocument') });
        await handleUiRpc('execute_command', { command: 'editor.action.formatDocument' }, host);
        expect(host.runCommand).toHaveBeenCalledWith('editor.action.formatDocument');
        await expect(handleUiRpc('execute_command', { command: 'rstudio.only' }, host)).rejects.toMatchObject({
            code: RPC_METHOD_NOT_FOUND,
        });
    });

    test('a password is asked in a masked input box; cancel is null', async () => {
        const host = fakeHost({ inputBox: vi.fn(async () => 's3cret') });
        await expect(handleUiRpc('ask_for_password', { prompt: 'Password: ' }, host)).resolves.toBe('s3cret');
        expect(host.inputBox).toHaveBeenCalledWith({ prompt: 'Password: ', password: true });
        const cancelled = fakeHost();
        await expect(handleUiRpc('ask_for_password', { prompt: 'x' }, cancelled)).resolves.toBeNull();
    });

    test('show_prompt passes the default and its timeout in ms', async () => {
        const host = fakeHost({ inputBox: vi.fn(async () => 'typed') });
        await expect(
            handleUiRpc('show_prompt', { title: 'T', message: 'M', default: 'd', timeout: 60 }, host),
        ).resolves.toBe('typed');
        expect(host.inputBox).toHaveBeenCalledWith({ title: 'T', prompt: 'M', value: 'd', password: false, timeoutMs: 60000 });
    });

    test('show_question gives button labels, defaulting empty ones', async () => {
        const host = fakeHost({ question: vi.fn(async () => true) });
        await expect(
            handleUiRpc('show_question', { title: 'T', message: 'M', ok_button_title: '', cancel_button_title: 'No' }, host),
        ).resolves.toBe(true);
        expect(host.question).toHaveBeenCalledWith('T', 'M', 'OK', 'No');
    });

    test('workspace_folder and last_active_editor_context are null without one', async () => {
        const host = fakeHost();
        await expect(handleUiRpc('workspace_folder', undefined, host)).resolves.toBeNull();
        await expect(handleUiRpc('last_active_editor_context', undefined, host)).resolves.toBeNull();
    });

    test('modify_editor_selections checks its ranges and values', async () => {
        const host = fakeHost();
        const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } };
        await handleUiRpc('modify_editor_selections', { selections: [range], values: ['ab'] }, host);
        expect(host.modifySelections).toHaveBeenCalledWith([range], ['ab']);
        await expect(
            handleUiRpc('modify_editor_selections', { selections: [range], values: [] }, host),
        ).rejects.toMatchObject({ code: RPC_INVALID_PARAMS });
        await expect(
            handleUiRpc('modify_editor_selections', { selections: [{ start: 1 }], values: ['x'] }, host),
        ).rejects.toMatchObject({ code: RPC_INVALID_PARAMS });
    });

    test('an unknown method is method-not-found', async () => {
        await expect(handleUiRpc('evaluate_when_clause', { when_clause: 'true' }, fakeHost())).rejects.toBeInstanceOf(UiRpcError);
    });
});

describe('answerUiRpcLine', () => {
    test('a result and an error carry the request id', async () => {
        const host = fakeHost({ workspaceFolder: () => '/home/u/proj' });
        expect(JSON.parse((await answerUiRpcLine('{"id":7,"method":"workspace_folder"}', host))!)).toEqual({
            id: 7,
            result: '/home/u/proj',
        });
        expect(JSON.parse((await answerUiRpcLine('{"id":8,"method":"nope"}', host))!)).toMatchObject({
            id: 8,
            error: { code: RPC_METHOD_NOT_FOUND },
        });
    });

    test('a malformed line gets no reply', async () => {
        await expect(answerUiRpcLine('not json', fakeHost())).resolves.toBeUndefined();
        await expect(answerUiRpcLine('{"method":"x"}', fakeHost())).resolves.toBeUndefined();
    });
});

describe('UiRpcServer', () => {
    test('a {"cancel": id} line closes that request\'s input box', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-rpc-cancel-'));
        let signal: AbortSignal | undefined;
        const host = fakeHost({
            inputBox: vi.fn(
                (options: { signal?: AbortSignal }) =>
                    new Promise<string | undefined>((resolve) => {
                        signal = options.signal;
                        options.signal?.addEventListener('abort', () => resolve(undefined));
                    }),
            ),
        });
        const server = await UiRpcServer.start(host, () => {}, dir);
        try {
            const reply = await new Promise<string>((resolve, reject) => {
                const socket = net.connect(server.socketPath);
                socket.setEncoding('utf8');
                let data = '';
                socket.on('data', (chunk: string) => {
                    data += chunk;
                    if (data.includes('\n')) {
                        socket.end();
                        resolve(data.trim());
                    }
                });
                socket.on('error', reject);
                socket.write('{"id":7,"method":"ask_for_password","params":{"prompt":"Pw"}}\n');
                setTimeout(() => socket.write('{"cancel":7}\n'), 50);
            });
            expect(signal?.aborted).toBe(true);
            expect(JSON.parse(reply)).toEqual({ id: 7, result: null });
        } finally {
            server.dispose();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('answers requests on its socket, line by line', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-rpc-'));
        const server = await UiRpcServer.start(fakeHost({ workspaceFolder: () => '/w' }), () => {}, dir);
        try {
            const replies = await new Promise<string[]>((resolve, reject) => {
                const socket = net.connect(server.socketPath);
                let data = '';
                socket.setEncoding('utf8');
                socket.on('data', (chunk: string) => {
                    data += chunk;
                    const lines = data.split('\n').filter(Boolean);
                    if (lines.length === 2) {
                        socket.end();
                        resolve(lines);
                    }
                });
                socket.on('error', reject);
                socket.write('{"id":1,"method":"workspace_folder"}\n{"id":2,"method":"nope"}\n');
            });
            const byId = Object.fromEntries(replies.map((l) => JSON.parse(l)).map((r) => [r.id, r]));
            expect(byId[1]).toEqual({ id: 1, result: '/w' });
            expect(byId[2].error.code).toBe(RPC_METHOD_NOT_FOUND);
        } finally {
            server.dispose();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('refuses a socket directory others can enter', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-rpc-open-'));
        fs.chmodSync(dir, 0o755);
        try {
            await expect(UiRpcServer.start(fakeHost(), () => {}, dir)).rejects.toThrow(/not private/);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test("the newest server is named in 'current'; disposing an older one leaves it", async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-rpc-current-'));
        const current = path.join(dir, CURRENT_FILE);
        try {
            const first = await UiRpcServer.start(fakeHost(), () => {}, dir);
            expect(fs.readFileSync(current, 'utf8')).toBe(first.socketPath);
            const second = await UiRpcServer.start(fakeHost(), () => {}, dir);
            expect(fs.readFileSync(current, 'utf8')).toBe(second.socketPath);
            first.dispose();
            expect(fs.readFileSync(current, 'utf8')).toBe(second.socketPath);
            second.dispose();
            expect(fs.existsSync(current)).toBe(false);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
