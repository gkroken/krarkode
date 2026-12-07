import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import runnerR from '../../resources/scripts/testthat-run.R?raw';
import { getLogger, LogCategory } from '../logging/logger';
import { packageAt } from '../package/rPackage';
import { ParsedTest, parseTests, testPath } from './testParser';
import { LineBuffer, Outcome, ResultMessage, RunEvent, RunRecorder } from './testResults';

/** testthat's test files: tests/testthat/test*.R, as test_dir() finds them. */
const TEST_FILE = /[\\/]tests[\\/]testthat[\\/]test[^\\/]*\.[rR]$/;
const TEST_GLOB = '**/tests/testthat/test*.{R,r}';
/** Folders not searched for packages: libraries, caches, check output. */
const SKIP = /^(\.|node_modules$|renv$|packrat$|.*\.Rcheck$|R$|man$|src$|inst$|data$|vignettes$)/;

/**
 * test*.R files in tests/testthat folders under root, down to a few levels (a package at
 * the root, or packages in subfolders). Read from disk: VS Code's file search can miss a
 * file written a moment ago.
 */
export async function findTestFiles(root: string, depth = 4): Promise<string[]> {
    const found: string[] = [];
    const visit = async (dir: string, left: number): Promise<void> => {
        const testDir = path.join(dir, 'tests', 'testthat');
        try {
            for (const f of await fs.promises.readdir(testDir)) {
                if (/^test.*\.[rR]$/.test(f)) {
                    found.push(path.join(testDir, f));
                }
            }
        } catch {
            // no tests here
        }
        if (left === 0) {
            return;
        }
        let entries: fs.Dirent[];
        try {
            entries = await fs.promises.readdir(dir, { withFileTypes: true });
        } catch {
            return;
        }
        await Promise.all(
            entries
                .filter((e) => e.isDirectory() && e.name !== 'tests' && !SKIP.test(e.name))
                .map((e) => visit(path.join(dir, e.name), left - 1)),
        );
    };
    await visit(root, depth);
    return found.sort();
}

/** A test's id: its file's URI, then testthat's name for it (not "\0": VS Code's own ids use it). */
const testId = (file: vscode.Uri, name: string) => `${file.toString()}::${name}`;

export interface TestingHost {
    /** The R to run tests with: the active R session's, else the configured one. */
    rBinary(): Promise<string | undefined>;
    /** Runs code in the R console (installing testthat when it is missing). */
    runInConsole(code: string): void;
}

/** A folder of test files: tests/testthat, and the package it tests (if it is one). */
interface TestRoot {
    testDir: string;
    root: string;
    pkg?: string;
}

interface ItemData {
    root: TestRoot;
    /** The test file's name, as testthat's reporter gives it. */
    file: string;
    /** The labels down to this test; empty for a file. */
    labels: string[];
}

interface Job {
    root: TestRoot;
    files?: string[];
    desc?: string[];
    items: vscode.TestItem[];
}

export class RTestController implements vscode.Disposable {
    readonly controller: vscode.TestController;
    private readonly data = new WeakMap<vscode.TestItem, ItemData>();
    private readonly disposables: vscode.Disposable[] = [];
    private readonly log = getLogger().createChannel('runtime', LogCategory.Testing);
    private discovered: Promise<void> | undefined;
    private askedToInstall = false;

    constructor(private readonly host: TestingHost) {
        this.controller = vscode.tests.createTestController('krarkode.testthat', 'R (testthat)');
        this.controller.resolveHandler = async (item) => {
            if (item) {
                await this.parseFile(item.uri!);
            } else {
                await this.discover();
            }
        };
        this.controller.refreshHandler = async () => {
            this.discovered = undefined;
            await this.discover();
        };
        this.controller.createRunProfile('Run', vscode.TestRunProfileKind.Run, (req, token) => this.run(req, token), true);

        const watcher = vscode.workspace.createFileSystemWatcher(TEST_GLOB);
        watcher.onDidCreate((uri) => void this.parseFile(uri), undefined, this.disposables);
        watcher.onDidChange((uri) => {
            if (!vscode.workspace.textDocuments.some((d) => d.uri.toString() === uri.toString())) {
                void this.parseFile(uri);
            }
        }, undefined, this.disposables);
        watcher.onDidDelete((uri) => this.controller.items.delete(uri.toString()), undefined, this.disposables);
        this.disposables.push(
            watcher,
            vscode.workspace.onDidOpenTextDocument((d) => this.parseDocument(d)),
            vscode.workspace.onDidChangeTextDocument((e) => this.parseDocument(e.document)),
        );
        for (const d of vscode.workspace.textDocuments) {
            this.parseDocument(d);
        }
        // Now, not when the Test Explorer first opens: run buttons in test files' gutters
        // and Ctrl+Shift+T work from the start.
        void this.discover();
    }

    dispose(): void {
        this.disposables.forEach((d) => d.dispose());
        this.controller.dispose();
    }

    /** Runs a package's tests (all, if root is undefined) in the Test Explorer. */
    async runAll(root?: string): Promise<void> {
        await this.discover();
        const include: vscode.TestItem[] = [];
        this.controller.items.forEach((item) => {
            const d = this.data.get(item);
            if (d && (root === undefined || path.resolve(d.root.root) === path.resolve(root))) {
                include.push(item);
            }
        });
        if (include.length === 0) {
            void vscode.window.showInformationMessage(
                'No tests found: testthat looks for tests/testthat/test*.R. "R: Create a Test File" makes one.',
            );
            return;
        }
        const cts = new vscode.CancellationTokenSource();
        void vscode.commands.executeCommand('workbench.view.testing.focus');
        await this.run(new vscode.TestRunRequest(include), cts.token);
        cts.dispose();
    }

    private discover(): Promise<void> {
        this.discovered ??= (async () => {
            const files: string[] = [];
            for (const folder of vscode.workspace.workspaceFolders ?? []) {
                if (folder.uri.scheme === 'file') {
                    files.push(...(await findTestFiles(folder.uri.fsPath)));
                }
            }
            this.log.appendLine(`Tests: found ${files.length} testthat file(s)`);
            await Promise.all(files.map((f) => this.parseFile(vscode.Uri.file(f))));
        })();
        return this.discovered;
    }

    private rootOf(file: string): TestRoot {
        const testDir = path.dirname(file);
        const root = path.dirname(path.dirname(testDir));
        return { testDir, root, pkg: packageAt(root)?.name };
    }

    private parseDocument(doc: vscode.TextDocument): void {
        if (doc.uri.scheme === 'file' && TEST_FILE.test(doc.uri.fsPath)) {
            this.update(doc.uri, doc.getText());
        }
    }

    private async parseFile(uri: vscode.Uri): Promise<void> {
        const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
        if (open) {
            this.update(uri, open.getText());
            return;
        }
        try {
            this.update(uri, await fs.promises.readFile(uri.fsPath, 'utf8'));
        } catch {
            this.controller.items.delete(uri.toString());
        }
    }

    private update(uri: vscode.Uri, text: string): void {
        const root = this.rootOf(uri.fsPath);
        const name = path.basename(uri.fsPath);
        let file = this.controller.items.get(uri.toString());
        if (!file) {
            file = this.controller.createTestItem(uri.toString(), name, uri);
            this.controller.items.add(file);
        }
        file.description = root.pkg;
        this.data.set(file, { root, file: name, labels: [] });
        const build = (tests: ParsedTest[], parents: string[]): vscode.TestItem[] =>
            tests.map((t) => {
                const labels = [...parents, t.label];
                const item = this.controller.createTestItem(testId(uri, testPath(labels)), t.label, uri);
                item.range = new vscode.Range(t.span.startLine, t.span.startCol, t.span.endLine, t.span.endCol);
                this.data.set(item, { root, file: name, labels });
                item.children.replace(build(t.children, labels));
                return item;
            });
        file.children.replace(build(parseTests(text), []));
    }

    private findIn(item: vscode.TestItem, name: string): vscode.TestItem | undefined {
        const id = testId(item.uri!, name);
        let found: vscode.TestItem | undefined;
        const visit = (c: vscode.TestItemCollection) =>
            c.forEach((child) => {
                if (!found) {
                    if (child.id === id) {
                        found = child;
                    } else {
                        visit(child.children);
                    }
                }
            });
        visit(item.children);
        return found;
    }

    private fileItem(root: TestRoot, file: string): vscode.TestItem | undefined {
        return this.controller.items.get(vscode.Uri.file(path.join(root.testDir, file)).toString());
    }

    /** What to run: whole folders, files, or single tests (one R each, testthat's desc). */
    private jobs(request: vscode.TestRunRequest): Job[] {
        const include: vscode.TestItem[] = [];
        if (request.include) {
            include.push(...request.include);
        } else {
            this.controller.items.forEach((i) => include.push(i));
        }
        const excluded = new Set((request.exclude ?? []).map((i) => i.id));
        const byRoot = new Map<string, { root: TestRoot; files: vscode.TestItem[]; tests: vscode.TestItem[] }>();
        for (const item of include) {
            const d = this.data.get(item);
            if (!d || excluded.has(item.id)) {
                continue;
            }
            const entry = byRoot.get(d.root.testDir) ?? { root: d.root, files: [], tests: [] };
            byRoot.set(d.root.testDir, entry);
            (d.labels.length ? entry.tests : entry.files).push(item);
        }
        const jobs: Job[] = [];
        for (const { root, files, tests } of byRoot.values()) {
            if (files.length) {
                const all = request.include === undefined;
                jobs.push({ root, files: all ? undefined : files.map((f) => this.data.get(f)!.file), items: files });
            }
            const covered = new Set(files.map((f) => this.data.get(f)!.file));
            for (const t of tests) {
                const d = this.data.get(t)!;
                if (!covered.has(d.file)) {
                    jobs.push({ root, files: [d.file], desc: d.labels, items: [t] });
                }
            }
        }
        return jobs;
    }

    private async run(request: vscode.TestRunRequest, token: vscode.CancellationToken): Promise<void> {
        const run = this.controller.createTestRun(request);
        const jobs = this.jobs(request);
        const enqueue = (item: vscode.TestItem) => {
            run.enqueued(item);
            item.children.forEach(enqueue);
        };
        jobs.forEach((j) => j.items.forEach(enqueue));
        for (const job of jobs) {
            if (token.isCancellationRequested) {
                break;
            }
            await this.runJob(job, run, token);
        }
        run.end();
    }

    private async runJob(job: Job, run: vscode.TestRun, token: vscode.CancellationToken): Promise<void> {
        const leaves: vscode.TestItem[] = [];
        const collect = (i: vscode.TestItem) => {
            leaves.push(i);
            i.children.forEach(collect);
        };
        job.items.forEach(collect);
        const fail = (why: string) => {
            for (const i of leaves) {
                run.errored(i, new vscode.TestMessage(why));
            }
        };
        const r = await this.host.rBinary();
        if (!r) {
            fail('No R found to run the tests with.');
            return;
        }
        const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'krarkode-tests-'));
        const script = path.join(tmp, 'testthat-run.R');
        const specFile = path.join(tmp, 'spec.json');
        const events = path.join(tmp, 'events.jsonl');
        await fs.promises.writeFile(script, runnerR);
        await fs.promises.writeFile(events, '');
        await fs.promises.writeFile(
            specFile,
            JSON.stringify({ testDir: job.root.testDir, package: job.root.pkg ?? null, files: job.files ?? null, desc: job.desc ?? null, events }),
        );

        const recorder = new RunRecorder<vscode.TestItem>({
            find: (file, name) => {
                const f = this.fileItem(job.root, file);
                return f && this.findIn(f, name);
            },
            add: (file, name, line) => {
                const f = this.fileItem(job.root, file);
                if (!f) {
                    return undefined;
                }
                const labels = name.split(' / ');
                const item = this.controller.createTestItem(testId(f.uri!, name), labels[labels.length - 1], f.uri);
                if (line) {
                    item.range = new vscode.Range(line - 1, 0, line - 1, 0);
                }
                this.data.set(item, { root: job.root, file, labels });
                f.children.add(item);
                return item;
            },
            fileItem: (file) => this.fileItem(job.root, file),
            started: (item) => run.started(item),
            finished: (item, outcome, messages, ms) => report(run, item, outcome, messages, ms),
            output: (text, item) => run.appendOutput(text, undefined, item),
        });

        this.log.appendLine(`Tests: running ${JSON.stringify({ dir: job.root.testDir, files: job.files, desc: job.desc })} with ${r}`);
        const child = cp.spawn(r, ['--no-echo', '--no-restore', '--no-save', '-f', script, '--args', specFile], {
            cwd: job.root.root,
            detached: true,
            // As devtools::test(): skip_on_cran() tests run.
            env: { ...process.env, NOT_CRAN: 'true' },
        });
        const kill = token.onCancellationRequested(() => {
            try {
                process.kill(-child.pid!, 'SIGTERM');
            } catch {
                child.kill('SIGTERM');
            }
        });
        let stderrTail = '';
        const out = (chunk: Buffer) => run.appendOutput(chunk.toString('utf8').replace(/\r?\n/g, '\r\n'), undefined, recorder.current);
        child.stdout.on('data', out);
        child.stderr.on('data', (chunk: Buffer) => {
            stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4000);
            out(chunk);
        });

        const lines = new LineBuffer();
        let offset = 0;
        const drain = async () => {
            const fh = await fs.promises.open(events, 'r');
            try {
                const { size } = await fh.stat();
                if (size > offset) {
                    const buf = Buffer.alloc(size - offset);
                    await fh.read(buf, 0, buf.length, offset);
                    offset = size;
                    for (const line of lines.push(buf.toString('utf8'))) {
                        handle(line);
                    }
                }
            } finally {
                await fh.close();
            }
        };
        const handle = (line: string) => {
            try {
                recorder.handle(JSON.parse(line) as RunEvent);
            } catch (err) {
                this.log.appendLine(`Tests: unreadable event ${line.slice(0, 200)}: ${(err as Error).message}`);
            }
        };
        let busy = Promise.resolve();
        const timer = setInterval(() => {
            busy = busy.then(drain).catch(() => undefined);
        }, 200);
        const code = await new Promise<number | null>((resolve) => {
            child.on('error', (err) => {
                stderrTail += `\n${err.message}`;
                resolve(null);
            });
            child.on('close', (c) => resolve(c));
        });
        clearInterval(timer);
        await busy;
        await drain().catch(() => undefined);
        lines.flush().forEach(handle);
        kill.dispose();

        const why = token.isCancellationRequested ? 'Cancelled.' : recorder.finish(stderrTail);
        this.log.appendLine(`Tests: R exited ${code}${why ? `: ${why.split('\n')[0]}` : ''}`);
        for (const i of leaves) {
            if (!recorder.finishedItems.has(i) && !(i.children.size > 0 && why === undefined)) {
                if (why !== undefined) {
                    run.errored(i, new vscode.TestMessage(why));
                } else {
                    run.skipped(i);
                }
            }
        }
        if (recorder.missingPackage && !this.askedToInstall) {
            this.askedToInstall = true;
            const install = 'Install testthat';
            void vscode.window
                .showWarningMessage(`R's tests need ${recorder.missingPackage}, which isn't installed.`, install)
                .then((pick) => {
                    this.askedToInstall = false;
                    if (pick === install) {
                        this.host.runInConsole(`install.packages("${recorder.missingPackage}")`);
                    }
                });
        }
        await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
}

function report(run: vscode.TestRun, item: vscode.TestItem, outcome: Outcome, messages: ResultMessage[], ms: number): void {
    const msgs = messages.map((m) => {
        const msg = new vscode.TestMessage(m.text);
        if (m.file && m.line) {
            msg.location = new vscode.Location(vscode.Uri.file(m.file), new vscode.Position(m.line - 1, Math.max(0, (m.col ?? 1) - 1)));
        }
        return msg;
    });
    switch (outcome) {
        case 'passed':
            run.passed(item, ms);
            return;
        case 'failed':
            run.failed(item, msgs, ms);
            return;
        case 'errored':
            run.errored(item, msgs.length ? msgs : [new vscode.TestMessage('Error')], ms);
            return;
        case 'skipped':
            run.skipped(item);
            return;
    }
}
