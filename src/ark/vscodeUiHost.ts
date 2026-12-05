/**
 * VS Code's answers to the kernel's front-end requests (uiRpc.ts): dialogs and input
 * boxes, saving, and the editor the user last worked in.
 */
import * as vscode from 'vscode';
import { EditorContext, Range, Selection, UiHost } from './uiRpc';

function toSelection(document: vscode.TextDocument, s: vscode.Selection): Selection {
    return {
        active: { line: s.active.line, character: s.active.character },
        start: { line: s.start.line, character: s.start.character },
        end: { line: s.end.line, character: s.end.character },
        text: document.getText(s),
    };
}

export class VscodeUiHost implements UiHost, vscode.Disposable {
    /** The text editor the user last had active: the console has focus while R asks. */
    private lastEditor: vscode.TextEditor | undefined = vscode.window.activeTextEditor;
    private readonly subscription: vscode.Disposable;

    constructor(
        private readonly hooks: {
            runCode: (code: string, focus: boolean) => Promise<void>;
            focusConsole: () => Promise<void>;
        },
    ) {
        this.subscription = vscode.window.onDidChangeActiveTextEditor((editor) => {
            if (editor) {
                this.lastEditor = editor;
            }
        });
    }

    dispose(): void {
        this.subscription.dispose();
    }

    private editor(): vscode.TextEditor | undefined {
        const editor = this.lastEditor;
        if (editor && !editor.document.isClosed) {
            return vscode.window.visibleTextEditors.find((e) => e.document === editor.document) ?? editor;
        }
        return vscode.window.activeTextEditor;
    }

    async saveAll(titledOnly: boolean): Promise<void> {
        const dirty = vscode.workspace.textDocuments.filter((d) => d.isDirty && !(titledOnly && d.isUntitled));
        await Promise.all(dirty.map((d) => d.save()));
    }

    async hasCommand(id: string): Promise<boolean> {
        return (await vscode.commands.getCommands(true)).includes(id);
    }

    async runCommand(id: string): Promise<void> {
        await vscode.commands.executeCommand(id);
    }

    focusConsole(): Promise<void> {
        return this.hooks.focusConsole();
    }

    async inputBox(options: {
        title?: string;
        prompt: string;
        value?: string;
        password: boolean;
        timeoutMs?: number;
        signal?: AbortSignal;
    }): Promise<string | undefined> {
        const cancel = new vscode.CancellationTokenSource();
        const timer = options.timeoutMs ? setTimeout(() => cancel.cancel(), options.timeoutMs) : undefined;
        const onAbort = () => cancel.cancel();
        options.signal?.addEventListener('abort', onAbort);
        if (options.signal?.aborted) {
            cancel.cancel();
        }
        try {
            return await vscode.window.showInputBox(
                {
                    title: options.title || undefined,
                    prompt: options.prompt,
                    value: options.value,
                    password: options.password,
                    ignoreFocusOut: true,
                },
                cancel.token,
            );
        } finally {
            if (timer) {
                clearTimeout(timer);
            }
            options.signal?.removeEventListener('abort', onAbort);
            cancel.dispose();
        }
    }

    async question(title: string, message: string, ok: string, _cancel: string): Promise<boolean> {
        // VS Code's modal dialog adds its own Cancel button.
        const answer = await vscode.window.showInformationMessage(title || message, { modal: true, detail: title ? message : undefined }, ok);
        return answer === ok;
    }

    async dialog(title: string, message: string): Promise<void> {
        await vscode.window.showInformationMessage(title || message, { modal: true, detail: title ? message : undefined });
    }

    async newDocument(contents: string, languageId: string): Promise<void> {
        const document = await vscode.workspace.openTextDocument({ content: contents, language: languageId });
        await vscode.window.showTextDocument(document);
    }

    workspaceFolder(): string | undefined {
        return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    }

    editorContext(): EditorContext | undefined {
        const editor = this.editor();
        if (!editor) {
            return undefined;
        }
        const document = editor.document;
        const contents: string[] = [];
        for (let i = 0; i < document.lineCount; i++) {
            contents.push(document.lineAt(i).text);
        }
        const selections = editor.selections.map((s) => toSelection(document, s));
        return {
            document: {
                path: document.uri.scheme === 'file' ? document.uri.fsPath : document.uri.toString(),
                eol: document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n',
                is_closed: document.isClosed,
                is_dirty: document.isDirty,
                is_untitled: document.isUntitled,
                language_id: document.languageId,
                line_count: document.lineCount,
                version: document.version,
            },
            contents,
            selection: selections[0],
            selections,
        };
    }

    async modifySelections(ranges: Range[], values: string[]): Promise<void> {
        const editor = this.editor();
        if (!editor) {
            throw new Error('No editor is open');
        }
        const ok = await editor.edit((edit) => {
            ranges.forEach((r, i) => {
                edit.replace(new vscode.Range(r.start.line, r.start.character, r.end.line, r.end.character), values[i]);
            });
        });
        if (!ok) {
            throw new Error('The editor refused the edit');
        }
    }

    runCode(code: string, focus: boolean): Promise<void> {
        return this.hooks.runCode(code, focus);
    }
}
