import * as vscode from 'vscode';
import { defaultSessionName, mentionOtherSavedWorkspaces } from '../atelier';
import type { LanguageClient } from 'vscode-languageclient/node';
import * as util from '../util';
import * as sessionRegistry from './sessionRegistry';
import type { ArkSessionEntry } from './sessionRegistry';
import { getLogger, LogCategory } from '../logging/logger';
import { getStatementRange } from './statementRange';
import type { CodeLocation } from '../console/replClient';

type ConsoleRunner = (
    entry: ArkSessionEntry,
    text: string,
    location?: CodeLocation,
) => Promise<vscode.Terminal | undefined | 'done'>;

/**
 * Get selected text or word under cursor.
 */
export function getWordOrSelection(): string | undefined {
    const textEditor = vscode.window.activeTextEditor;
    if (!textEditor) {
        return undefined;
    }
    const selection = textEditor.selection;
    if (!selection.isEmpty) {
        return textEditor.document.getText(selection);
    }
    const range = textEditor.document.getWordRangeAtPosition(selection.active);
    if (range) {
        return textEditor.document.getText(range);
    }
    return undefined;
}

/**
 * Information about a selection for execution.
 */
export interface SelectionInfo {
    selectedText: string;
    linesDownToMoveCursor: number;
    /** Where selectedText is in the document, when it is the document's text there. */
    range?: vscode.Range;
}

/**
 * Where code from an R file sits in it, for the console to pass to Ark
 * (execute_request's `positron.code_location`), which puts the file's breakpoints into
 * the code with it. Lines count from 0 and characters are UTF-8 bytes, as Ark reads them.
 */
export function codeLocation(document: vscode.TextDocument, range: vscode.Range): CodeLocation | undefined {
    if (document.languageId !== 'r') {
        return undefined;
    }
    const bytes = (position: vscode.Position): number =>
        Buffer.byteLength(document.lineAt(position.line).text.slice(0, position.character), 'utf8');
    return {
        uri: document.uri.toString(),
        range: {
            start: { line: range.start.line, character: bytes(range.start) },
            end: { line: range.end.line, character: bytes(range.end) },
        },
    };
}

/**
 * Get the current selection info for execution.
 * If there's an active selection, return that text.
 * Otherwise, query the LSP for the complete statement range at the cursor.
 * Falls back to the current line if the LSP is unavailable.
 */
export async function getSelection(
    lspClient?: LanguageClient,
): Promise<SelectionInfo | undefined> {
    const textEditor = vscode.window.activeTextEditor;
    if (!textEditor) {
        return undefined;
    }
    const selection = textEditor.selection;
    if (!selection.isEmpty) {
        return {
            selectedText: textEditor.document.getText(selection),
            linesDownToMoveCursor: 0,
            range: new vscode.Range(selection.start, selection.end),
        };
    }

    // Try LSP statementRange for smart multi-line expression detection
    if (lspClient) {
        const result = await getStatementRange(lspClient, textEditor.document, selection.active);
        if (result) {
            const text = result.code ?? textEditor.document.getText(result.range);
            const linesDown = result.range.end.line + 1 - selection.active.line;
            getLogger().log(
                'runtime',
                LogCategory.Exec,
                'debug',
                `statementRange: lines ${result.range.start.line + 1}-${result.range.end.line + 1}, cursor advance ${linesDown}`,
            );
            return {
                selectedText: text,
                linesDownToMoveCursor: linesDown,
                ...(result.code === undefined ? { range: result.range } : {}),
            };
        }
    }

    // Fallback: current line only
    const line = textEditor.document.lineAt(selection.active.line);
    return {
        selectedText: line.text,
        linesDownToMoveCursor: 1,
        range: line.range,
    };
}

/**
 * Surround text with function calls.
 */
export function surroundSelection(text: string, functionNames: string[]): string {
    let result = text;
    for (const fn of functionNames) {
        result = `${fn}(${result})`;
    }
    return result;
}

/**
 * Convert a string to an R string literal.
 */
export function toRStringLiteral(value: string, quote: string = '"'): string {
    const escaped = value
        .replace(/\\/g, '\\\\')
        .replace(new RegExp(quote, 'g'), `\\${quote}`)
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\r')
        .replace(/\t/g, '\\t');
    return `${quote}${escaped}${quote}`;
}

/**
 * Save document if it has unsaved changes.
 */
export async function saveDocument(doc: vscode.TextDocument): Promise<boolean> {
    if (doc.isDirty) {
        return await doc.save();
    }
    return true;
}

/**
 * CodeExecutor handles running R code in Ark sessions.
 * It sends code to the active terminal where the Ark/Jupyter console is running.
 */
export class CodeExecutor implements vscode.Disposable {
    private readonly outputChannel = getLogger().createChannel('runtime', LogCategory.Exec);
    private readonly getClient: () => LanguageClient | undefined;

    constructor(getClient?: () => LanguageClient | undefined) {
        this.getClient = getClient ?? (() => undefined);
    }

    private runInConsole?: ConsoleRunner;

    private beforeRun?: (location: CodeLocation) => Promise<void>;

    /** Runs before code from a file goes to R, once its session is there (the debugger's wait). */
    setBeforeRun(hook: (location: CodeLocation) => Promise<void>): void {
        this.beforeRun = hook;
    }

    /** Where code runs: the session manager's console (panel, or the session's terminal). */
    setConsoleRunner(run: ConsoleRunner): void {
        this.runInConsole = run;
    }

    dispose(): void {
        this.outputChannel.dispose();
    }

    /**
     * Register code execution commands.
     */
    registerCommands(context: vscode.ExtensionContext): void {
        context.subscriptions.push(
            // With a string, runs that code: what other extensions pass (Quarto's cells,
            // through the R extension's r.runSelection, which Atelier forwards here).
            vscode.commands.registerCommand('krarkode.runSelection', (code?: unknown) =>
                typeof code === 'string' ? this.runCode(code) : this.runSelection(),
            ),
            vscode.commands.registerCommand('krarkode.runSelectionRetainCursor', () => this.runSelectionRetainCursor()),
            vscode.commands.registerCommand('krarkode.runSource', () => this.runSource(false)),
            vscode.commands.registerCommand('krarkode.runSourceWithEcho', () => this.runSource(true)),
            vscode.commands.registerCommand('krarkode.runFromLineToEnd', () => this.runFromLineToEnd()),
            vscode.commands.registerCommand('krarkode.runFromBeginningToLine', () => this.runFromBeginningToLine()),
            vscode.commands.registerCommand('krarkode.nrow', () => this.runSelectionOrWord(['nrow'])),
            vscode.commands.registerCommand('krarkode.length', () => this.runSelectionOrWord(['length'])),
            vscode.commands.registerCommand('krarkode.head', () => this.runSelectionOrWord(['head'])),
            vscode.commands.registerCommand('krarkode.thead', () => this.runSelectionOrWord(['t', 'head'])),
            vscode.commands.registerCommand('krarkode.names', () => this.runSelectionOrWord(['names'])),
            vscode.commands.registerCommand('krarkode.view', () => this.runSelectionOrWord(['View'])),
            vscode.commands.registerCommand('krarkode.runCommand', (command: string) => this.runCommand(command)),
            vscode.commands.registerCommand('krarkode.runCommandWithSelectionOrWord', (command: string) =>
                this.runCommandWithSelectionOrWord(command),
            ),
            vscode.commands.registerCommand('krarkode.runCommandWithEditorPath', (command: string) =>
                this.runCommandWithEditorPath(command),
            ),
        );
    }

    /**
     * Run selected text or current line, then move cursor to next line.
     */
    public async runSelection(): Promise<void> {
        await this.runSelectionInArk(true);
    }

    /**
     * Run selected text or current line, keep cursor position.
     */
    public async runSelectionRetainCursor(): Promise<void> {
        await this.runSelectionInArk(false);
    }

    /**
     * Run selected text wrapped with function calls.
     */
    public async runSelectionOrWord(functionNames: string[]): Promise<void> {
        const text = getWordOrSelection();
        if (!text) {
            return;
        }
        const wrappedText = surroundSelection(text, functionNames);
        await this.runTextInArk(wrappedText);
    }

    /**
     * Source the active file.
     */
    public async runSource(echo: boolean): Promise<void> {
        const wad = vscode.window.activeTextEditor?.document;
        if (!wad) {
            return;
        }
        const isSaved = await saveDocument(wad);
        if (!isSaved) {
            return;
        }
        const rPath = toRStringLiteral(wad.fileName, '"');
        let encodingParam = util.config().get<string>('krarkode.source.encoding');
        if (encodingParam === undefined) {
            encodingParam = 'UTF-8';
        }
        const params = [`${rPath}`, `encoding = "${encodingParam}"`];
        const echoParam = util.config().get<boolean>('krarkode.source.echo');
        if (echoParam || echo) {
            params.push('echo = TRUE');
        }
        await this.runTextInArk(`source(${params.join(', ')})`);
    }

    /**
     * Run from the beginning of the file to the current line.
     */
    public async runFromBeginningToLine(): Promise<void> {
        const textEditor = vscode.window.activeTextEditor;
        if (!textEditor) {
            return;
        }
        const endLine = textEditor.selection.end.line;
        const charactersOnLine = textEditor.document.lineAt(endLine).text.length;
        const endPos = new vscode.Position(endLine, charactersOnLine);
        const range = new vscode.Range(new vscode.Position(0, 0), endPos);
        const text = textEditor.document.getText(range);
        if (text === undefined) {
            return;
        }
        await this.runTextInArk(text);
    }

    /**
     * Run from the current line to the end of the file.
     */
    public async runFromLineToEnd(): Promise<void> {
        const textEditor = vscode.window.activeTextEditor;
        if (!textEditor) {
            return;
        }
        const startLine = textEditor.selection.start.line;
        const startPos = new vscode.Position(startLine, 0);
        const endLine = textEditor.document.lineCount;
        const range = new vscode.Range(startPos, new vscode.Position(endLine, 0));
        const text = textEditor.document.getText(range);
        await this.runTextInArk(text);
    }

    /**
     * Run custom command replacing $$ with selection/word.
     */
    public async runCommandWithSelectionOrWord(rCommand: string): Promise<void> {
        const text = getWordOrSelection();
        if (!text) {
            return;
        }
        const call = rCommand.replace(/\$\$/g, text);
        await this.runTextInArk(call);
    }

    /**
     * Run custom command replacing $$ with active file path.
     */
    public async runCommandWithEditorPath(rCommand: string): Promise<void> {
        const textEditor = vscode.window.activeTextEditor;
        if (!textEditor) {
            return;
        }
        const wad: vscode.TextDocument = textEditor.document;
        const isSaved = await saveDocument(wad);
        if (isSaved) {
            const rPath = toRStringLiteral(wad.fileName, '');
            const call = rCommand.replace(/\$\$/g, rPath);
            await this.runTextInArk(call);
        }
    }

    /**
     * Run arbitrary R command.
     */
    public async runCommand(rCommand: string): Promise<void> {
        await this.runTextInArk(rCommand);
    }

    /**
     * Run selection with cursor movement handling.
     */
    private async runSelectionInArk(moveCursor: boolean): Promise<void> {
        const selectionInfo = await getSelection(this.getClient());
        if (!selectionInfo) {
            return;
        }
        const document = vscode.window.activeTextEditor?.document;
        const location =
            document && selectionInfo.range ? codeLocation(document, selectionInfo.range) : undefined;
        if (moveCursor && selectionInfo.linesDownToMoveCursor > 0) {
            const textEditor = vscode.window.activeTextEditor;
            if (!textEditor) {
                return;
            }
            const lineCount = textEditor.document.lineCount;
            if (selectionInfo.linesDownToMoveCursor + textEditor.selection.end.line === lineCount) {
                const endPos = new vscode.Position(lineCount, textEditor.document.lineAt(lineCount - 1).text.length);
                await textEditor.edit((e) => e.insert(endPos, '\n'));
            }
            await vscode.commands.executeCommand('cursorMove', {
                to: 'down',
                value: selectionInfo.linesDownToMoveCursor,
            });
            await vscode.commands.executeCommand('cursorMove', { to: 'wrappedLineFirstNonWhitespaceCharacter' });
        }
        await this.runTextInArk(selectionInfo.selectedText, true, location);
    }

    /**
     * Runs code in the active session's console, starting a session if there is none:
     * the kernel's execute_code request, and code other extensions pass (Quarto cells).
     */
    async runCode(text: string): Promise<void> {
        if (text.trim() === '') {
            return;
        }
        await this.runTextInArk(text);
    }

    /**
     * Run text in the Ark session via the active terminal.
     */
    private async runTextInArk(text: string, execute: boolean = true, location?: CodeLocation): Promise<void> {
        const entry = await this.pickSessionForExecution();
        if (!entry) {
            return;
        }

        if (location && this.beforeRun) {
            await this.beforeRun(location);
        }
        const target = this.runInConsole ? await this.runInConsole(entry, text, location) : this.getActiveTerminal();
        if (target === 'done') {
            await sessionRegistry.updateSessionAttachmentValidated(entry.name, new Date().toISOString());
            return;
        }
        const terminal = target;
        if (!terminal) {
            void vscode.window.showWarningMessage('No active terminal found. Please open a Jupyter console first.');
            return;
        }

        const useBracketedPaste = util.config().get<boolean>('krarkode.terminal.bracketedPaste') ?? true;
        if (useBracketedPaste) {
            // Wrap with ANSI bracketed paste escape sequences so the terminal
            // treats the entire block as a single paste operation.
            terminal.sendText(`\x1b[200~${text}\x1b[201~`, execute);
        } else {
            // Line-by-line fallback with configurable delay
            const sendDelay = util.config().get<number>('krarkode.terminal.sendDelay') ?? 8;
            const lines = text.split('\n');
            for (const [i, line] of lines.entries()) {
                if (i > 0 && sendDelay > 0) {
                    await new Promise((resolve) => setTimeout(resolve, sendDelay));
                }
                const isLast = i === lines.length - 1;
                terminal.sendText(line, isLast ? execute : true);
            }
        }

        await sessionRegistry.updateSessionAttachmentValidated(entry.name, new Date().toISOString());
        sessionRegistry.setActiveSessionName(entry.name);
    }

    /**
     * Get active terminal.
     */
    private getActiveTerminal(): vscode.Terminal | undefined {
        return vscode.window.activeTerminal;
    }

    /**
     * Pick a session for code execution.
     */
    private async pickSessionForExecution(): Promise<ArkSessionEntry | undefined> {
        // R code runs in an R session, also while a Python session is the active one.
        const rSessions = async () =>
            (await sessionRegistry.loadRegistryValidated()).filter((e) => sessionRegistry.languageOf(e) === 'r');
        let registry = await rSessions();
        if (registry.length === 0) {
            // No session: start one, as Positron does, then run the code in it.
            await vscode.commands.executeCommand('krarkode.createArkSession', defaultSessionName());
            mentionOtherSavedWorkspaces();
            registry = await rSessions();
            if (registry.length === 0) {
                return undefined;
            }
        }

        const activeName = sessionRegistry.getActiveSessionName();
        if (activeName) {
            const entry = registry.find((item) => item.name === activeName);
            if (entry) {
                return entry;
            }
        }
        const lastR = await sessionRegistry.getActiveRSessionValidated();
        if (lastR && registry.some((e) => e.name === lastR.name)) {
            return lastR;
        }

        if (registry.length === 1) {
            return registry[0];
        }

        const selected = await vscode.window.showQuickPick(
            registry.map((entry) => ({
                label: sessionRegistry.displayName(entry), name: entry.name,
                description: entry.tmuxSessionName ?? entry.mode,
            })),
            { placeHolder: 'Select Ark session to run code' },
        );
        if (!selected) {
            return undefined;
        }
        return registry.find((entry) => entry.name === selected.name);
    }
}
