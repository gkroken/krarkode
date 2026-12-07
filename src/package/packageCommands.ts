import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { getLogger, LogCategory } from '../logging/logger';
import { checkStatus, CheckProblem, definitionLine, parseCheckLog } from './checkLog';
import { packageAt, packageOf, parseDescription, RPackage, rString, withTestthat } from './rPackage';

export interface PackageHost {
    /** The R to use: the active R session's, else the configured one. */
    rBinary(): Promise<string | undefined>;
    /** Runs code in the R console, starting a session if there is none. */
    runInConsole(code: string): void;
    /** Whether an R session is running (Install reloads the package in it). */
    hasRSession(): Promise<boolean>;
    /** Runs the package's tests in the Test Explorer. */
    runTests(root: string): Promise<void>;
}

/** The context key the package commands' keys and menus go by. */
const CONTEXT = 'krarkode.isRPackage';

/** Single-quoted for sh. */
const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export class PackageCommands implements vscode.Disposable {
    private readonly disposables: vscode.Disposable[] = [];
    private readonly problems = vscode.languages.createDiagnosticCollection('R CMD check');
    private readonly log = getLogger().createChannel('runtime', LogCategory.Package);
    private readonly installed = new Map<string, number>();
    private current: RPackage | undefined;

    constructor(private readonly host: PackageHost) {
        const cmd = (id: string, fn: () => unknown) => vscode.commands.registerCommand(id, fn);
        this.disposables.push(
            this.problems,
            cmd('krarkode.package.loadAll', () => this.withPackage((p) => this.inConsole(p, 'pkgload', `pkgload::load_all(${rString(p.root)})`))),
            cmd('krarkode.package.document', () => this.withPackage((p) => this.document(p))),
            cmd('krarkode.package.test', () => this.withPackage((p) => this.host.runTests(p.root))),
            cmd('krarkode.package.check', () => this.withPackage((p) => this.check(p))),
            cmd('krarkode.package.install', () => this.withPackage((p) => this.install(p))),
            cmd('krarkode.package.build', () => this.withPackage((p) => this.build(p))),
            cmd('krarkode.package.testFile', () => this.withPackage((p) => this.switchTestFile(p))),
            vscode.window.onDidChangeActiveTextEditor(() => this.updateContext()),
            vscode.workspace.onDidChangeWorkspaceFolders(() => this.updateContext()),
        );
        this.updateContext();
    }

    dispose(): void {
        this.disposables.forEach((d) => d.dispose());
    }

    /** The package of the active editor's file, else the workspace folder's if it is one. */
    private package(): RPackage | undefined {
        const uri = vscode.window.activeTextEditor?.document.uri;
        if (uri?.scheme === 'file') {
            const folder = vscode.workspace.getWorkspaceFolder(uri);
            const pkg = folder ? packageOf(uri.fsPath, folder.uri.fsPath) : packageAt(path.dirname(uri.fsPath));
            if (pkg) {
                return pkg;
            }
        }
        for (const f of vscode.workspace.workspaceFolders ?? []) {
            const pkg = packageAt(f.uri.fsPath);
            if (pkg) {
                return pkg;
            }
        }
        return undefined;
    }

    private updateContext(): void {
        // Focus moving to the Console or a side bar keeps the editor's package.
        if (vscode.window.activeTextEditor || !this.current) {
            this.current = this.package();
        }
        void vscode.commands.executeCommand('setContext', CONTEXT, this.current !== undefined);
    }

    private async withPackage(fn: (pkg: RPackage) => unknown): Promise<void> {
        const pkg = this.package() ?? this.current;
        if (!pkg) {
            void vscode.window.showInformationMessage(
                'Not in an R package: these commands work in a folder with a DESCRIPTION file whose Package field is a valid package name.',
            );
            return;
        }
        await vscode.workspace.saveAll(false);
        await fn(pkg);
    }

    /** Whether R has the package; asks to install it when not. Remembered for a minute. */
    private async has(pkg: RPackage, name: string): Promise<boolean> {
        const at = this.installed.get(name);
        if (at && Date.now() - at < 60_000) {
            return true;
        }
        const r = await this.host.rBinary();
        if (!r) {
            void vscode.window.showErrorMessage('No R found.');
            return false;
        }
        const ok = await new Promise<boolean>((resolve) => {
            cp.execFile(
                r,
                ['--no-echo', '--no-restore', '--no-save', '-e', `cat(requireNamespace(${rString(name)}, quietly = TRUE))`],
                { cwd: pkg.root, timeout: 60_000 },
                (err, stdout) => resolve(!err && stdout.trim().endsWith('TRUE')),
            );
        });
        if (ok) {
            this.installed.set(name, Date.now());
        }
        return ok;
    }

    /** Runs code in the console once R has the package it needs; offers to install it. */
    private async inConsole(pkg: RPackage, needs: string, code: string): Promise<void> {
        if (await this.has(pkg, needs)) {
            this.host.runInConsole(code);
            return;
        }
        const install = `Install ${needs}`;
        const pick = await vscode.window.showWarningMessage(`This needs the R package ${needs}, which isn't installed.`, install);
        if (pick === install) {
            this.host.runInConsole(`install.packages(${rString(needs)}); ${code}`);
        }
    }

    private document(pkg: RPackage): Promise<void> {
        if (!pkg.roxygen) {
            void vscode.window.showInformationMessage(
                `${pkg.name}'s documentation isn't made with roxygen2 (no RoxygenNote in DESCRIPTION), so there is nothing to generate.`,
            );
            return Promise.resolve();
        }
        return this.inConsole(pkg, 'roxygen2', `roxygen2::roxygenise(${rString(pkg.root)})`);
    }

    /** Runs a shell script as a VS Code task (its terminal shows the output); the exit code. */
    private async task(name: string, script: string, cwd: string): Promise<number | undefined> {
        const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(cwd)) ?? vscode.TaskScope.Workspace;
        const task = new vscode.Task(
            { type: 'krarkode-r', task: name },
            folder,
            name,
            'R',
            new vscode.ShellExecution(script, { cwd, executable: '/bin/sh', shellArgs: ['-c'] }),
        );
        task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, panel: vscode.TaskPanelKind.Dedicated, clear: true };
        const execution = await vscode.tasks.executeTask(task);
        return new Promise((resolve) => {
            const done = vscode.tasks.onDidEndTaskProcess((e) => {
                if (e.execution === execution) {
                    done.dispose();
                    resolve(e.exitCode);
                }
            });
        });
    }

    private async build(pkg: RPackage): Promise<void> {
        const r = await this.host.rBinary();
        if (!r) {
            return;
        }
        const out = path.dirname(pkg.root);
        const code = await this.task(`Build ${pkg.name}`, `${sh(r)} CMD build ${sh(pkg.root)}`, out);
        if (code === 0) {
            const version = this.version(pkg);
            void vscode.window.showInformationMessage(`Built ${pkg.name}_${version}.tar.gz in ${out}.`);
        }
    }

    private version(pkg: RPackage): string {
        try {
            return parseDescription(fs.readFileSync(path.join(pkg.root, 'DESCRIPTION'), 'utf8')).Version ?? '';
        } catch {
            return '';
        }
    }

    /**
     * The shell step that regenerates a roxygen2 package's documentation and NAMESPACE
     * before it is built (as RStudio's Build pane does): '' when there is nothing to do,
     * undefined when the command can't go on (roxygen2 is missing and the package has no
     * NAMESPACE yet; the user is offered to install it).
     */
    private async documentStep(pkg: RPackage, r: string, what: string): Promise<string | undefined> {
        if (!pkg.roxygen) {
            return '';
        }
        if (await this.has(pkg, 'roxygen2')) {
            return `${sh(r)} --no-echo --no-restore -e ${sh(`roxygen2::roxygenise(${rString(pkg.root)})`)}`;
        }
        if (fs.existsSync(path.join(pkg.root, 'NAMESPACE'))) {
            return `echo ${sh('roxygen2 is not installed: the documentation and NAMESPACE are not regenerated.')}`;
        }
        const install = 'Install roxygen2';
        const pick = await vscode.window.showWarningMessage(
            `${pkg.name} has no NAMESPACE yet: roxygen2 makes it, and it isn't installed. ${what} again once it is.`,
            install,
        );
        if (pick === install) {
            this.host.runInConsole('install.packages("roxygen2")');
        }
        return undefined;
    }

    /**
     * Documented first (roxygen2), R CMD INSTALL, then, in a running R session, the package reloaded (as
     * devtools::install() does): the session and its objects stay.
     */
    private async install(pkg: RPackage): Promise<void> {
        const r = await this.host.rBinary();
        if (!r) {
            return;
        }
        const document = await this.documentStep(pkg, r, 'Install');
        if (document === undefined) {
            return;
        }
        const code = await this.task(
            `Install ${pkg.name}`,
            [document, `${sh(r)} CMD INSTALL --preclean --no-multiarch --with-keep.source ${sh(pkg.root)}`].filter(Boolean).join(' && '),
            pkg.root,
        );
        if (code !== 0) {
            void vscode.window.showErrorMessage(`Installing ${pkg.name} failed: see the terminal.`);
            return;
        }
        if (await this.host.hasRSession()) {
            const name = rString(pkg.name);
            this.host.runInConsole(
                `if (isNamespaceLoaded(${name})) { if (requireNamespace("pkgload", quietly = TRUE)) pkgload::unload(${name}) else unloadNamespace(${name}) }; library(${pkg.name})`,
            );
        } else {
            void vscode.window.showInformationMessage(`Installed ${pkg.name} ${this.version(pkg)}.`);
        }
    }

    /**
     * R CMD build and R CMD check in a terminal (roxygen2 first, as devtools::check()),
     * then what it found in the Problems view, at the file and line it names.
     */
    private async check(pkg: RPackage): Promise<void> {
        const r = await this.host.rBinary();
        if (!r) {
            return;
        }
        const document = await this.documentStep(pkg, r, 'Check');
        if (document === undefined) {
            return;
        }
        const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'krarkode-check-'));
        const tarball = `${pkg.name}_${this.version(pkg)}.tar.gz`;
        const script = [
            'set -e',
            // As devtools::check(): CRAN-only checks and skip_on_cran() tests are off.
            'export NOT_CRAN=true _R_CHECK_CRAN_INCOMING_=false _R_CHECK_CRAN_INCOMING_REMOTE_=false',
            document,
            `${sh(r)} CMD build --no-manual ${sh(pkg.root)}`,
            `${sh(r)} CMD check --no-manual ${sh(tarball)}`,
        ]
            .filter(Boolean)
            .join('\n');
        this.problems.clear();
        await this.task(`Check ${pkg.name}`, script, dir);
        const logFile = path.join(dir, `${pkg.name}.Rcheck`, '00check.log');
        let log: string;
        try {
            log = await fs.promises.readFile(logFile, 'utf8');
        } catch {
            void vscode.window.showErrorMessage(`R CMD check didn't run for ${pkg.name}: see the terminal (R CMD build may have failed).`);
            return;
        }
        const problems = parseCheckLog(log);
        this.show(pkg, problems);
        const status = checkStatus(log) ?? 'done';
        this.log.appendLine(`Check: ${pkg.name}: ${status} (${logFile})`);
        const show = 'Show Problems';
        const msg = `R CMD check of ${pkg.name}: ${status}`;
        const pick = await (problems.some((p) => p.severity === 'error')
            ? vscode.window.showErrorMessage(msg, show)
            : problems.length
              ? vscode.window.showWarningMessage(msg, show)
              : vscode.window.showInformationMessage(msg));
        if (pick === show) {
            void vscode.commands.executeCommand('workbench.actions.view.problems');
        }
    }

    /** The problems, each at the file it names (found in the package), else DESCRIPTION. */
    private show(pkg: RPackage, problems: CheckProblem[]): void {
        const byFile = new Map<string, vscode.Diagnostic[]>();
        const rFiles = (() => {
            try {
                return fs.readdirSync(path.join(pkg.root, 'R')).filter((f) => /\.[rR]$/.test(f));
            } catch {
                return [];
            }
        })();
        for (const p of problems) {
            let file = path.join(pkg.root, 'DESCRIPTION');
            let line = 0;
            if (p.file) {
                const found = ['', 'R', 'man', 'src', 'vignettes', 'tests/testthat', 'tests', 'inst']
                    .map((sub) => path.join(pkg.root, sub, p.file!))
                    .find((f) => fs.existsSync(f));
                if (found) {
                    file = found;
                    line = Math.max(0, (p.line ?? 1) - 1);
                }
            } else if (p.func) {
                for (const f of rFiles) {
                    const full = path.join(pkg.root, 'R', f);
                    const at = definitionLine(fs.readFileSync(full, 'utf8'), p.func);
                    if (at !== undefined) {
                        file = full;
                        line = at;
                        break;
                    }
                }
            }
            const severity =
                p.severity === 'error'
                    ? vscode.DiagnosticSeverity.Error
                    : p.severity === 'warning'
                      ? vscode.DiagnosticSeverity.Warning
                      : vscode.DiagnosticSeverity.Information;
            const d = new vscode.Diagnostic(
                new vscode.Range(line, 0, line, 1000),
                `${p.severity.toUpperCase()}: ${p.check}${p.details ? `\n${p.details}` : ''}`,
                severity,
            );
            d.source = 'R CMD check';
            byFile.set(file, [...(byFile.get(file) ?? []), d]);
        }
        for (const [file, diags] of byFile) {
            this.problems.set(vscode.Uri.file(file), diags);
        }
    }

    /**
     * From R/foo.R to tests/testthat/test-foo.R and back. A missing test file is made,
     * with testthat set up in the package if it isn't yet (tests/testthat.R, Suggests).
     */
    private async switchTestFile(pkg: RPackage): Promise<void> {
        const doc = vscode.window.activeTextEditor?.document;
        const file = doc?.uri.scheme === 'file' ? doc.uri.fsPath : undefined;
        const testDir = path.join(pkg.root, 'tests', 'testthat');
        if (file && path.dirname(file) === testDir) {
            const base = path.basename(file).replace(/^test[-_]?/, '');
            const source = path.join(pkg.root, 'R', base);
            if (fs.existsSync(source)) {
                await vscode.window.showTextDocument(vscode.Uri.file(source));
            } else {
                void vscode.window.showInformationMessage(`No R/${base} for this test file.`);
            }
            return;
        }
        let base = file && path.dirname(file) === path.join(pkg.root, 'R') ? path.basename(file) : undefined;
        if (!base) {
            const name = await vscode.window.showInputBox({ prompt: 'Name of the test file (test-<name>.R)', placeHolder: 'name' });
            if (!name) {
                return;
            }
            base = `${name.replace(/\.[rR]$/, '')}.R`;
        }
        const testFile = path.join(testDir, `test-${base}`);
        if (!fs.existsSync(testFile)) {
            const changed = this.setUpTestthat(pkg);
            fs.mkdirSync(testDir, { recursive: true });
            fs.writeFileSync(testFile, 'test_that("", {\n  expect_equal(2 * 2, 4)\n})\n');
            if (changed.length) {
                void vscode.window.showInformationMessage(`Set up testthat for ${pkg.name}: ${changed.join(', ')}.`);
            }
        }
        const editor = await vscode.window.showTextDocument(vscode.Uri.file(testFile));
        if (/^test_that\("", \{/.test(editor.document.lineAt(0).text)) {
            editor.selection = new vscode.Selection(0, 11, 0, 11);
        }
    }

    /** tests/testthat.R and testthat in Suggests (edition 3), as usethis::use_testthat(). */
    private setUpTestthat(pkg: RPackage): string[] {
        const changed: string[] = [];
        const runner = path.join(pkg.root, 'tests', 'testthat.R');
        if (!fs.existsSync(runner)) {
            fs.mkdirSync(path.dirname(runner), { recursive: true });
            fs.writeFileSync(runner, `library(testthat)\nlibrary(${pkg.name})\n\ntest_check(${rString(pkg.name)})\n`);
            changed.push('tests/testthat.R');
        }
        const descFile = path.join(pkg.root, 'DESCRIPTION');
        const edit = withTestthat(fs.readFileSync(descFile, 'utf8'));
        if (edit.changed.length) {
            fs.writeFileSync(descFile, edit.text);
            changed.push(...edit.changed);
        }
        return changed;
    }
}
