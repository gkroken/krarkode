/**
 * Answers the Ark kernel's front-end requests (`rpc_request` on the Jupyter stdin
 * channel): what rstudioapi calls such as documentSaveAll, askForPassword or
 * getActiveDocumentContext need from the editor while R waits. The console (or any
 * client that sent the code) passes each request here and sends the answer back to
 * the kernel. Every request gets an answer, a result or a JSON-RPC error, so R never
 * waits forever.
 *
 * Methods and result shapes follow Ark's ui comm (`UiFrontendRequest` /
 * `UiFrontendReply` in amalthea's ui_comm.rs).
 */

/** JSON-RPC error codes. */
export const RPC_INVALID_PARAMS = -32602;
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INTERNAL_ERROR = -32603;

export class UiRpcError extends Error {
    constructor(
        readonly code: number,
        message: string,
    ) {
        super(message);
    }
}

export interface Position {
    line: number;
    character: number;
}

export interface Range {
    start: Position;
    end: Position;
}

export interface Selection {
    active: Position;
    start: Position;
    end: Position;
    text: string;
}

/** Ark's EditorContext: the last active editor, for getActiveDocumentContext. */
export interface EditorContext {
    document: {
        path: string;
        eol: string;
        is_closed: boolean;
        is_dirty: boolean;
        is_untitled: boolean;
        language_id: string;
        line_count: number;
        version: number;
    };
    contents: string[];
    selection: Selection;
    selections: Selection[];
}

/** What the handler needs from the editor (vscodeUiHost.ts is VS Code's). */
export interface UiHost {
    /** Saves modified documents; with titledOnly, only those that have a file. */
    saveAll(titledOnly: boolean): Promise<void>;
    hasCommand(id: string): Promise<boolean>;
    runCommand(id: string): Promise<void>;
    focusConsole(): Promise<void>;
    /** undefined when the user cancels. */
    /** signal: aborted when R stops waiting (an interrupt); the box closes. */
    inputBox(options: {
        title?: string;
        prompt: string;
        value?: string;
        password: boolean;
        timeoutMs?: number;
        signal?: AbortSignal;
    }): Promise<string | undefined>;
    question(title: string, message: string, ok: string, cancel: string): Promise<boolean>;
    dialog(title: string, message: string): Promise<void>;
    newDocument(contents: string, languageId: string): Promise<void>;
    workspaceFolder(): string | undefined;
    editorContext(): EditorContext | undefined;
    modifySelections(ranges: Range[], values: string[]): Promise<void>;
    runCode(code: string, focus: boolean): Promise<void>;
}

/** Positron command IDs that Ark's rstudioapi shims use, done the VS Code way. */
const SAVE_ALL_TITLED = 'workbench.action.files.saveAllTitled';
const FOCUS_CONSOLE = 'workbench.action.positronConsole.focusConsole';

function str(params: Record<string, unknown>, key: string, fallback?: string): string {
    const value = params[key];
    if (typeof value === 'string') {
        return value;
    }
    if (fallback !== undefined) {
        return fallback;
    }
    throw new UiRpcError(RPC_INVALID_PARAMS, `Missing string parameter "${key}"`);
}

function isPosition(value: unknown): value is Position {
    const p = value as Position;
    return typeof p === 'object' && p !== null && Number.isInteger(p.line) && Number.isInteger(p.character);
}

function ranges(value: unknown): Range[] {
    if (!Array.isArray(value) || !value.every((r) => isPosition(r?.start) && isPosition(r?.end))) {
        throw new UiRpcError(RPC_INVALID_PARAMS, 'Expected "selections" to be a list of ranges');
    }
    return value as Range[];
}

/** The result for one request, or a UiRpcError. */
export async function handleUiRpc(method: string, rawParams: unknown, host: UiHost, signal?: AbortSignal): Promise<unknown> {
    const params = (typeof rawParams === 'object' && rawParams !== null ? rawParams : {}) as Record<string, unknown>;
    switch (method) {
        case 'execute_command': {
            const command = str(params, 'command');
            if (command === SAVE_ALL_TITLED) {
                await host.saveAll(true);
                return null;
            }
            if (command === FOCUS_CONSOLE) {
                await host.focusConsole();
                return null;
            }
            if (!(await host.hasCommand(command))) {
                throw new UiRpcError(RPC_METHOD_NOT_FOUND, `VS Code has no command "${command}"`);
            }
            await host.runCommand(command);
            return null;
        }
        case 'ask_for_password':
            return (await host.inputBox({ prompt: str(params, 'prompt', 'Password'), password: true, signal })) ?? null;
        case 'show_prompt': {
            const timeout = typeof params.timeout === 'number' && params.timeout > 0 ? params.timeout * 1000 : undefined;
            return (
                (await host.inputBox({
                    title: str(params, 'title', ''),
                    prompt: str(params, 'message', ''),
                    value: str(params, 'default', ''),
                    password: false,
                    timeoutMs: timeout,
                    signal,
                })) ?? null
            );
        }
        case 'show_question':
            return host.question(
                str(params, 'title', ''),
                str(params, 'message', ''),
                str(params, 'ok_button_title', '') || 'OK',
                str(params, 'cancel_button_title', '') || 'Cancel',
            );
        case 'show_dialog':
            await host.dialog(str(params, 'title', ''), str(params, 'message', ''));
            return null;
        case 'new_document':
            await host.newDocument(str(params, 'contents', ''), str(params, 'language_id', 'r'));
            return null;
        case 'workspace_folder':
            return host.workspaceFolder() ?? null;
        case 'last_active_editor_context':
            return host.editorContext() ?? null;
        case 'modify_editor_selections': {
            const selections = ranges(params.selections);
            const values = params.values;
            if (!Array.isArray(values) || values.length !== selections.length || !values.every((v) => typeof v === 'string')) {
                throw new UiRpcError(RPC_INVALID_PARAMS, 'Expected one string value per selection');
            }
            await host.modifySelections(selections, values as string[]);
            return null;
        }
        case 'execute_code':
            await host.runCode(str(params, 'code'), params.focus === true);
            return null;
        case 'debug_sleep': {
            const ms = typeof params.ms === 'number' ? Math.min(params.ms, 60_000) : 0;
            await new Promise((resolve) => setTimeout(resolve, ms));
            return null;
        }
        default:
            // evaluate_when_clause among them: VS Code's API can't evaluate a when clause.
            throw new UiRpcError(RPC_METHOD_NOT_FOUND, `The editor can't answer "${method}"`);
    }
}

/** The reply line for one request line, as the console expects it. */
export async function answerUiRpcLine(line: string, host: UiHost, signal?: AbortSignal): Promise<string | undefined> {
    let request: { id?: unknown; method?: unknown; params?: unknown };
    try {
        request = JSON.parse(line);
    } catch {
        return undefined;
    }
    if (typeof request.id !== 'number' || typeof request.method !== 'string') {
        return undefined;
    }
    try {
        const result = await handleUiRpc(request.method, request.params, host, signal);
        return JSON.stringify({ id: request.id, result: result ?? null });
    } catch (err) {
        const code = err instanceof UiRpcError ? err.code : RPC_INTERNAL_ERROR;
        const message = err instanceof Error ? err.message : String(err);
        return JSON.stringify({ id: request.id, error: { code, message } });
    }
}
