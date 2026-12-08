/**
 * The Background Jobs view (Session side bar), a terminal per job for its output, and
 * the commands: R: Source as Background Job, Stop, Remove, Clear Finished.
 */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { FINISHED, Job, toTerminal } from './jobModel';
import { JobSession, JobsService, rString } from './jobsService';

export interface JobsViewHost {
    sessions(): Promise<JobSession[]>;
    /** The active R session, if any (its R runs the job; its objects can go with it). */
    activeSession(): Promise<JobSession | undefined>;
    /** The R a job runs when there is no session. */
    rBinary(): Promise<string | undefined>;
    sidecarPath(): string;
    sidecarEnv(): NodeJS.ProcessEnv;
    log(message: string): void;
}

const ICON: Record<Job['state'], vscode.ThemeIcon> = {
    idle: new vscode.ThemeIcon('clock'),
    running: new vscode.ThemeIcon('sync~spin'),
    succeeded: new vscode.ThemeIcon('pass', new vscode.ThemeColor('testing.iconPassed')),
    failed: new vscode.ThemeIcon('error', new vscode.ThemeColor('testing.iconFailed')),
    cancelled: new vscode.ThemeIcon('circle-slash'),
};

class JobsTree implements vscode.TreeDataProvider<Job> {
    private readonly emitter = new vscode.EventEmitter<Job | undefined>();
    readonly onDidChangeTreeData = this.emitter.event;

    constructor(private readonly service: JobsService) {}

    refresh(): void {
        this.emitter.fire(undefined);
    }

    getChildren(element?: Job): Job[] {
        if (element) {
            return [];
        }
        // Running first, then the newest.
        return [...this.service.jobs.values()].sort(
            (a, b) => Number(FINISHED.has(a.state)) - Number(FINISHED.has(b.state)) || (b.started ?? 0) - (a.started ?? 0),
        );
    }

    getTreeItem(job: Job): vscode.TreeItem {
        const item = new vscode.TreeItem(job.name, vscode.TreeItemCollapsibleState.None);
        item.id = job.id;
        item.description = this.service.describe(job);
        item.iconPath = ICON[job.state];
        const where = job.session ? ` (from session ${job.session})` : '';
        item.tooltip = `${job.name}${where}\n${this.service.describe(job)}`;
        item.contextValue = `krarkodeJob${this.service.canStop(job) ? '.stoppable' : ''}${FINISHED.has(job.state) ? '.finished' : ''}`;
        item.command = { command: 'krarkode.jobs.show', title: 'Show Output', arguments: [job] };
        item.accessibilityInformation = { label: `${job.name}, ${this.service.describe(job)}` };
        return item;
    }
}

/** A job's output in a terminal: what there is so far, then as it comes. */
class JobTerminal implements vscode.Pseudoterminal {
    private readonly writeEmitter = new vscode.EventEmitter<string>();
    readonly onDidWrite = this.writeEmitter.event;
    private subscription: { dispose(): void } | undefined;
    private ended = false;

    constructor(
        private readonly service: JobsService,
        private readonly id: string,
        private readonly onClose: () => void,
    ) {}

    open(): void {
        this.writeEmitter.fire(toTerminal(this.service.log(this.id)));
        this.subscription = this.service.onOutput((id, text) => {
            if (id === this.id) {
                this.writeEmitter.fire(toTerminal(text));
            }
        });
        this.maybeEnd();
    }

    /** Once the job is done, a line saying how it ended. */
    maybeEnd(): void {
        const job = this.service.jobs.get(this.id);
        if (job && FINISHED.has(job.state) && !this.ended) {
            this.ended = true;
            this.writeEmitter.fire(toTerminal(this.service.footer(job)));
        }
    }

    handleInput(data: string): void {
        // Ctrl+C stops a job that can be stopped, as in a terminal.
        if (data === '\x03') {
            void this.service.stop(this.id);
        }
    }

    close(): void {
        this.subscription?.dispose();
        this.onClose();
    }
}

/** Runs R code in a session through the sidecar, silently (nothing in the Console). */
export function runSilently(host: JobsViewHost, connectionFile: string, code: string, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        execFile(
            host.sidecarPath(),
            ['execute', '--connection-file', connectionFile, '--code', Buffer.from(code).toString('base64'), '--code-base64', '--wait-for-idle', '--silent', '--timeout-ms', '600000'],
            { env: host.sidecarEnv(), timeout: 620_000, signal },
            (err, _stdout, stderr) => (err ? reject(new Error(stderr.trim().split('\n').pop() || err.message)) : resolve()),
        );
    });
}

export function registerJobs(context: vscode.ExtensionContext, service: JobsService, host: JobsViewHost): void {
    const tree = new JobsTree(service);
    const view = vscode.window.createTreeView('krarkodeJobs', { treeDataProvider: tree });
    const terminals = new Map<string, { terminal: vscode.Terminal; pty: JobTerminal }>();

    const setAny = () => void vscode.commands.executeCommand('setContext', 'krarkode.jobs.any', service.jobs.size > 0);
    const refresh = () => {
        tree.refresh();
        setAny();
        for (const t of terminals.values()) {
            t.pty.maybeEnd();
        }
    };
    context.subscriptions.push(view, service.onDidChange(refresh));
    setAny();

    // Elapsed times tick while something runs.
    const ticker = setInterval(() => {
        if ([...service.jobs.values()].some((j) => j.state === 'running') && view.visible) {
            tree.refresh();
        }
    }, 1000);
    context.subscriptions.push({ dispose: () => clearInterval(ticker) });

    const show = (job: Job | undefined) => {
        if (!job) {
            return;
        }
        let entry = terminals.get(job.id);
        if (!entry) {
            const pty = new JobTerminal(service, job.id, () => terminals.delete(job.id));
            const terminal = vscode.window.createTerminal({ name: `Job: ${job.name}`, pty, iconPath: new vscode.ThemeIcon('run') });
            entry = { terminal, pty };
            terminals.set(job.id, entry);
        }
        entry.terminal.show(true);
    };

    const sourceAsJob = async (uri?: vscode.Uri) => {
        const target = uri instanceof vscode.Uri ? uri : vscode.window.activeTextEditor?.document.uri;
        // Each step up to the options list is logged (info): when the list doesn't show,
        // the log says how far the command got (atelier-a0f3118-N1).
        host.log(`Jobs: Source as Background Job: ${target?.fsPath ?? 'no editor'}`);
        if (!target || target.scheme !== 'file' || !/\.r$/i.test(target.fsPath)) {
            void vscode.window.showWarningMessage('Source as Background Job runs an R script (.R): open one first.');
            return;
        }
        const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === target.toString());
        if (doc?.isDirty) {
            await doc.save();
        }
        const session = await host.activeSession();
        host.log(`Jobs: the Console's session: ${session?.name ?? 'none'}`);
        const rBinary = session?.rBinary ?? (await host.rBinary());
        host.log(`Jobs: the job's R: ${rBinary ?? 'none'}`);
        if (!rBinary) {
            void vscode.window.showErrorMessage('No R found to run the job.');
            return;
        }
        let importFile: string | undefined;
        let exportTo: string | undefined;
        const script = target.fsPath;
        const name = path.basename(script);
        if (session) {
            // As RStudio's dialog: a copy of the session's objects in, the job's objects back.
            const copyIn = `with a copy of ${session.name}'s global environment`;
            const pick = await vscode.window.showQuickPick(
                [
                    { label: 'Run', description: 'on its own', importEnv: false, exportEnv: false },
                    { label: 'Run with a copy of the global environment', description: copyIn, importEnv: true, exportEnv: false },
                    { label: "Run, then copy its objects to the global environment", description: 'when it succeeds', importEnv: false, exportEnv: true },
                    { label: 'Run with a copy, and copy its objects back', description: 'both', importEnv: true, exportEnv: true },
                ],
                {
                    title: `Source ${name} as a background job (in ${path.basename(path.dirname(script))}/)`,
                    placeHolder: "The job's R is separate from the Console's: share objects with it?",
                    ignoreFocusOut: true,
                },
            );
            if (!pick) {
                return;
            }
            const picks = [...(pick.importEnv ? [{ key: 'import' }] : []), ...(pick.exportEnv ? [{ key: 'export' }] : [])];
            if (picks.some((p) => p.key === 'import')) {
                const sessionsJobs = path.join(session.dir, 'jobs');
                fs.mkdirSync(sessionsJobs, { recursive: true });
                importFile = path.join(sessionsJobs, `import-${Date.now()}.RData`);
                // R copies them when it is next idle: say so, and let it be cancelled
                // (krarkode-7862e5a-N1). A cancelled copy still runs once R is free; its
                // file is then unused.
                const file = importFile;
                const cancelled = await vscode.window.withProgress(
                    {
                        location: vscode.ProgressLocation.Notification,
                        title: `Copying ${session.name}'s global environment for the job (once R is idle)…`,
                        cancellable: true,
                    },
                    async (_progress, token) => {
                        const abort = new AbortController();
                        const sub = token.onCancellationRequested(() => abort.abort());
                        try {
                            await runSilently(
                                host,
                                path.join(session.dir, 'connection.json'),
                                `local(suppressWarnings(save(list = ls(globalenv(), all.names = TRUE), envir = globalenv(), file = ${rString(file)})))`,
                                abort.signal,
                            );
                        } catch (err) {
                            host.log(`Jobs: copying the global environment failed: ${(err as Error).message}`);
                        } finally {
                            sub.dispose();
                        }
                        return token.isCancellationRequested;
                    },
                );
                if (cancelled) {
                    return;
                }
                if (!fs.existsSync(importFile)) {
                    void vscode.window.showErrorMessage(`Could not copy ${session.name}'s global environment for the job (is R busy?).`);
                    return;
                }
            }
            if (picks.some((p) => p.key === 'export')) {
                exportTo = 'R_GlobalEnv';
            }
        }
        const job = service.runScript({ script, name, session: session?.name, rBinary, importFile, exportTo });
        await vscode.commands.executeCommand('krarkodeJobs.focus', { preserveFocus: true });
        show(job);
    };

    const jobOf = (arg: unknown): Job | undefined =>
        typeof arg === 'string' ? service.jobs.get(arg) : (arg as Job | undefined) ?? view.selection[0];

    context.subscriptions.push(
        vscode.commands.registerCommand('krarkode.jobs.sourceActive', sourceAsJob),
        vscode.commands.registerCommand('krarkode.jobs.show', (arg?: unknown) => show(jobOf(arg))),
        vscode.commands.registerCommand('krarkode.jobs.stop', (arg?: unknown) => {
            const job = jobOf(arg);
            return job ? service.stop(job.id) : undefined;
        }),
        vscode.commands.registerCommand('krarkode.jobs.remove', (arg?: unknown) => {
            const job = jobOf(arg);
            if (job) {
                terminals.get(job.id)?.terminal.dispose();
                service.remove(job.id);
            }
        }),
        vscode.commands.registerCommand('krarkode.jobs.clearFinished', () => {
            for (const job of service.jobs.values()) {
                if (FINISHED.has(job.state)) {
                    terminals.get(job.id)?.terminal.dispose();
                }
            }
            service.clearFinished();
        }),
    );
}
