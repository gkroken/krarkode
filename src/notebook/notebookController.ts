// Jupyter notebooks (.ipynb) run by krarkode, as Positron runs them: one kernel per open
// notebook, Ark for an R notebook and ipykernel for a Python one, outputs drawn inline by
// VS Code's own renderers (plots, HTML tables, errors). Without this the image's
// notebooks had no kernel at all ("Browse marketplace for kernel extensions").
//
// One controller for both languages: VS Code picks a kernel by itself only when exactly
// one matches the notebook (its kernel history ignores a controller's affinity), so two
// (R and Python) would make the user choose every time. The notebook's language (its
// kernelspec or language_info, else its cells) decides which kernel starts, and the
// controller's label follows the active notebook.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import * as util from '../util';
import { findPythonInterpreter, hasIpykernel, installIpykernel } from '../python/pythonKernel';
import { cellOutput, JupyterOutput, STDERR, STDOUT, streamItem } from './outputs';
import { KernelLaunch, NotebookKernel } from './notebookKernel';

const NOTEBOOK_TYPE = 'jupyter-notebook';

export type Language = 'r' | 'python';

/** The notebook's language from its metadata (kernelspec, language_info), if it says. */
export function notebookLanguage(metadata: Record<string, unknown> | undefined): Language | undefined {
    const nb = (metadata?.metadata as Record<string, unknown> | undefined) ?? metadata ?? {};
    const spec = nb.kernelspec as { language?: string; name?: string } | undefined;
    const info = nb.language_info as { name?: string } | undefined;
    const name = (spec?.language ?? info?.name ?? spec?.name ?? '').toLowerCase();
    if (name === 'r' || name === 'ir' || name === 'ark') {
        return 'r';
    }
    if (name.startsWith('python')) {
        return 'python';
    }
    return undefined;
}

function toVscodeOutput(output: { items: { mime: string; data: Uint8Array }[]; metadata: Record<string, unknown> }) {
    return new vscode.NotebookCellOutput(
        output.items.map((item) => new vscode.NotebookCellOutputItem(item.data, item.mime)),
        output.metadata,
    );
}

/** Puts one cell's kernel events into its execution. */
class CellRun {
    private clearPending = false;
    private lastStream: { output: vscode.NotebookCellOutput; mime: string } | undefined;
    private readonly displays = new Map<string, vscode.NotebookCellOutput>();
    private writes: Promise<unknown> = Promise.resolve();

    constructor(private readonly execution: vscode.NotebookCellExecution) {}

    /** Waits for every output to be written (they go in order). */
    flushed(): Promise<unknown> {
        return this.writes;
    }

    private then(step: () => Thenable<unknown> | void): void {
        this.writes = this.writes.then(step).catch(() => undefined);
    }

    output(output: JupyterOutput): void {
        if (output.output_type === 'clear_output') {
            if (output.wait) {
                this.clearPending = true;
            } else {
                this.clear();
            }
            return;
        }
        if (this.clearPending) {
            this.clearPending = false;
            this.clear();
        }
        if (output.output_type === 'update_display_data') {
            const target = output.display_id ? this.displays.get(output.display_id) : undefined;
            const converted = cellOutput({ ...output, output_type: 'display_data' });
            if (target && converted) {
                const items = converted.items.map((i) => new vscode.NotebookCellOutputItem(i.data, i.mime));
                this.then(() => this.execution.replaceOutputItems(items, target));
            }
            return;
        }
        if (output.output_type === 'stream') {
            const item = streamItem(output.name, Array.isArray(output.text) ? output.text.join('') : (output.text ?? ''));
            const last = this.lastStream;
            if (last && last.mime === item.mime) {
                this.then(() => this.execution.appendOutputItems(new vscode.NotebookCellOutputItem(item.data, item.mime), last.output));
                return;
            }
            const converted = toVscodeOutput({ items: [item], metadata: { outputType: 'stream' } });
            this.lastStream = { output: converted, mime: item.mime === STDERR ? STDERR : STDOUT };
            this.then(() => this.execution.appendOutput(converted));
            return;
        }
        const converted = cellOutput(output);
        if (!converted) {
            return;
        }
        this.lastStream = undefined;
        const vsOutput = toVscodeOutput(converted);
        if (output.display_id) {
            this.displays.set(output.display_id, vsOutput);
        }
        this.then(() => this.execution.appendOutput(vsOutput));
    }

    private clear(): void {
        this.lastStream = undefined;
        this.displays.clear();
        this.then(() => this.execution.clearOutput());
    }
}

/** A notebook's language: its metadata's, else its first R or Python code cell's, else Python. */
export function languageOf(metadata: Record<string, unknown> | undefined, cellLanguages: string[]): Language {
    const fromMetadata = notebookLanguage(metadata);
    if (fromMetadata) {
        return fromMetadata;
    }
    const cell = cellLanguages.find((l) => l === 'r' || l === 'python');
    return (cell as Language | undefined) ?? 'python';
}

const LABELS: Record<Language, string> = { r: 'R (Ark)', python: 'Python' };

export class NotebookKernels implements vscode.Disposable {
    private readonly controller: vscode.NotebookController;
    /** Per notebook (its URI): its kernel, once started (or starting), and its language. */
    private readonly kernels = new Map<string, { language: Language; kernel: Promise<NotebookKernel> }>();
    private readonly disposables: vscode.Disposable[] = [];
    /** A notebook's kernel started (ready) or stopped: Variables may follow it. */
    private readonly changed = new vscode.EventEmitter<void>();
    readonly onDidChangeKernels = this.changed.event;

    constructor(
        private readonly log: (message: string) => void,
        /** Where krarkode_ipython.py is: a Python notebook's Variables. */
        private readonly pythonModuleDir?: string,
        /** The R a new session starts (the project's choice, renv.lock's, else PATH's). */
        private readonly rBinary: () => Promise<string | undefined> = () => util.getRBinaryPath(),
    ) {
        this.controller = vscode.notebooks.createNotebookController('krarkode', NOTEBOOK_TYPE, LABELS.python);
        this.controller.supportedLanguages = ['r', 'python'];
        this.controller.supportsExecutionOrder = true;
        this.controller.description = 'krarkode: Ark for R, ipykernel for Python';
        this.controller.executeHandler = (cells, notebook) => this.run(cells, notebook);
        this.controller.interruptHandler = (notebook) => this.interrupt(notebook);
        this.disposables.push(
            this.controller,
            vscode.window.onDidChangeActiveNotebookEditor(() => this.relabel()),
            vscode.workspace.onDidCloseNotebookDocument((notebook) => this.stop(notebook)),
            vscode.commands.registerCommand('krarkode.notebook.restartKernel', () => this.restartActive()),
        );
        this.relabel();
    }

    private languageOf(notebook: vscode.NotebookDocument): Language {
        const running = this.kernels.get(notebook.uri.toString());
        if (running) {
            return running.language;
        }
        const cells = notebook.getCells().filter((c) => c.kind === vscode.NotebookCellKind.Code);
        return languageOf(notebook.metadata as Record<string, unknown>, cells.map((c) => c.document.languageId));
    }

    /** The label in the notebook's toolbar: the active notebook's language. */
    private relabel(): void {
        const notebook = vscode.window.activeNotebookEditor?.notebook;
        if (notebook?.notebookType === NOTEBOOK_TYPE) {
            this.controller.label = LABELS[this.languageOf(notebook)];
        }
    }

    private folderOf(notebook: vscode.NotebookDocument): string {
        const folder = vscode.workspace.getWorkspaceFolder(notebook.uri)?.uri.fsPath;
        if (notebook.uri.scheme === 'file') {
            return folder ?? path.dirname(notebook.uri.fsPath);
        }
        return folder ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
    }

    /** The command that starts a kernel for the notebook, or an error message. */
    private async launch(language: Language, notebook: vscode.NotebookDocument): Promise<KernelLaunch> {
        const cwd = notebook.uri.scheme === 'file' ? path.dirname(notebook.uri.fsPath) : this.folderOf(notebook);
        if (language === 'python') {
            const python = await findPythonInterpreter(this.folderOf(notebook));
            if (!python) {
                throw new Error('No Python found: make a .venv in the project, or select an interpreter.');
            }
            if (!(await hasIpykernel(python))) {
                const install = 'Install ipykernel';
                const choice = await vscode.window.showWarningMessage(
                    `Running this notebook needs ipykernel in ${python}.`,
                    install,
                );
                const failed = choice === install ? await installIpykernel(python) : 'not installed';
                if (failed) {
                    throw new Error(`ipykernel isn't installed in ${python} (${failed}).`);
                }
            }
            // Variables for the notebook, as for a Python session in the Console.
            const startup = this.pythonModuleDir
                ? ['--IPKernelApp.exec_files=' + this.pythonStartup(this.pythonModuleDir)]
                : [];
            return {
                language,
                command: python,
                args: ['-m', 'ipykernel_launcher', '-f', '{connectionFile}', ...startup],
                env: process.env,
                cwd,
            };
        }
        const env = { ...process.env };
        const r = await this.rBinary();
        if (r) {
            const home = (await util.spawnAsync(r, ['RHOME'], { env })).stdout?.trim().split(/\r?\n/).pop();
            if (home) {
                env.R_HOME = home;
            }
        }
        return {
            language,
            command: util.resolveArkPath(),
            args: ['--connection_file', '{connectionFile}', '--session-mode', 'notebook', '--log', '{dir}/ark.log'],
            env,
            cwd,
        };
    }

    /** A private folder (mkdtemp, 0700) for the startup file; removed on dispose. */
    private startupDir: string | undefined;

    /**
     * A file ipykernel runs as it starts: loads krarkode_ipython (Variables' comm). In a
     * folder of its own, made with mkdtemp, never a predictable name in the shared /tmp
     * (krarkode-2956833-F1): another user could create it first, or rewrite it.
     */
    private pythonStartup(moduleDir: string): string {
        if (!this.startupDir || !fs.existsSync(this.startupDir)) {
            this.startupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krarkode-notebook-'));
        }
        const file = path.join(this.startupDir, 'startup.py');
        fs.rmSync(file, { force: true });
        fs.writeFileSync(
            file,
            [
                'def __krarkode_notebook():',
                '    import sys',
                '    try:',
                `        sys.path.append(${JSON.stringify(moduleDir)})`,
                "        get_ipython().extension_manager.load_extension('krarkode_ipython')",
                '    except Exception as err:',
                "        print('krarkode: no Variables for this notebook:', err, file=sys.stderr)",
                '__krarkode_notebook()',
                'del __krarkode_notebook',
                '',
            ].join('\n'),
            { flag: 'wx', mode: 0o600 },
        );
        return file;
    }

    /** The connection file of the notebook's kernel, once it is running. */
    async connectionFileFor(notebook: vscode.NotebookDocument): Promise<{ file: string; language: Language } | undefined> {
        const running = this.kernels.get(notebook.uri.toString());
        if (!running) {
            return undefined;
        }
        try {
            return { file: (await running.kernel).connectionFile, language: running.language };
        } catch {
            return undefined;
        }
    }

    private kernelFor(language: Language, notebook: vscode.NotebookDocument): Promise<NotebookKernel> {
        const key = notebook.uri.toString();
        const existing = this.kernels.get(key);
        if (existing) {
            return existing.kernel;
        }
        const starting = (async () => {
            const launch = await this.launch(language, notebook);
            const kernel = await NotebookKernel.start(launch, util.resolveSidecarPath(), process.env, this.log);
            kernel.onDeath((message) => {
                if (this.kernels.get(key)?.kernel === starting) {
                    this.kernels.delete(key);
                }
                this.changed.fire();
                void vscode.window.showWarningMessage(`The notebook's ${language === 'r' ? 'R' : 'Python'} kernel stopped: ${message}`);
            });
            return kernel;
        })();
        this.kernels.set(key, { language, kernel: starting });
        void starting.then(() => this.changed.fire(), () => undefined);
        starting.catch(() => {
            if (this.kernels.get(key)?.kernel === starting) {
                this.kernels.delete(key);
            }
        });
        return starting;
    }

    private async run(cells: vscode.NotebookCell[], notebook: vscode.NotebookDocument): Promise<void> {
        const language = this.languageOf(notebook);
        this.relabel();
        // Every cell is queued at once (VS Code shows them pending); after an error the
        // rest are not run, as in Jupyter.
        const executions = cells.map((cell) => this.controller.createNotebookCellExecution(cell));
        let stopped = false;
        for (const execution of executions) {
            if (stopped) {
                execution.start();
                execution.end(undefined);
                continue;
            }
            execution.start(Date.now());
            await execution.clearOutput();
            const cellRun = new CellRun(execution);
            let ok = false;
            try {
                const cellLanguage = execution.cell.document.languageId;
                if (cellLanguage !== language) {
                    throw new Error(
                        `This is a ${LABELS[language]} notebook (from its metadata); a ${cellLanguage} cell can't run in it.`,
                    );
                }
                const kernel = await this.kernelFor(language, notebook);
                execution.token.onCancellationRequested(() => kernel.interrupt());
                ok = await kernel.execute(execution.cell.document.getText(), {
                    executionCount: (count) => {
                        execution.executionOrder = count;
                    },
                    output: (output) => cellRun.output(output),
                    input: (prompt, password) =>
                        Promise.resolve(vscode.window.showInputBox({ prompt: prompt || 'Input', password, ignoreFocusOut: true })),
                });
            } catch (err) {
                cellRun.output({
                    output_type: 'error',
                    ename: 'Kernel',
                    evalue: err instanceof Error ? err.message : String(err),
                    traceback: [],
                });
            }
            await cellRun.flushed();
            execution.end(ok, Date.now());
            stopped = !ok;
        }
    }

    private interrupt(notebook: vscode.NotebookDocument): void {
        void this.kernels.get(notebook.uri.toString())?.kernel.then((kernel) => kernel.interrupt(), () => undefined);
    }

    private stop(notebook: vscode.NotebookDocument): void {
        const key = notebook.uri.toString();
        const running = this.kernels.get(key);
        this.kernels.delete(key);
        void running?.kernel.then((k) => k.dispose(), () => undefined);
        this.changed.fire();
    }

    /** Restart: stops the active notebook's kernel and starts a new one, as Jupyter does. */
    private async restartActive(): Promise<void> {
        const notebook = vscode.window.activeNotebookEditor?.notebook;
        if (!notebook || notebook.notebookType !== NOTEBOOK_TYPE) {
            return;
        }
        const language = this.languageOf(notebook);
        this.stop(notebook);
        await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: `Restarting the notebook's ${LABELS[language]} kernel…` },
            async () => {
                try {
                    await this.kernelFor(language, notebook);
                } catch (err) {
                    void vscode.window.showErrorMessage(
                        `The notebook's kernel didn't start: ${err instanceof Error ? err.message : String(err)}`,
                    );
                }
            },
        );
    }

    dispose(): void {
        for (const running of this.kernels.values()) {
            void running.kernel.then((k) => k.dispose(), () => undefined);
        }
        this.kernels.clear();
        if (this.startupDir) {
            fs.rmSync(this.startupDir, { recursive: true, force: true });
        }
        this.changed.dispose();
        for (const d of this.disposables) {
            d.dispose();
        }
    }
}
