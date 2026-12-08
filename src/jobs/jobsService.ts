/**
 * Background jobs: R scripts run in an R of their own (R: Source as Background Job,
 * rstudioapi::jobRunScript), and jobs R code reports (rstudioapi::jobAdd and friends).
 *
 * A script job lives in a folder of its own under the workspace's storage: spec.json,
 * output.log (the R process writes it directly), and result once R is done. The service
 * only reads those files, so a job keeps running, and is found again, when the window
 * reloads. R's reports come from each R session's jobs/events.jsonl (jobs.R).
 */
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {
    appendLog,
    applyEvent,
    describeJob,
    FINISHED,
    formatElapsed,
    Job,
    JobEvent,
    JobState,
    MAX_LOG_CHARS,
    parseEvent,
} from './jobModel';

export interface JobSession {
    name: string;
    /** The session's folder (beside its connection file): jobs/events.jsonl is there. */
    dir: string;
    rBinary?: string;
}

export interface JobsHost {
    /** Where script jobs keep their folders (the workspace's storage). */
    storageDir(): string;
    /** The R sessions running now. */
    sessions(): Promise<JobSession[]>;
    /** Runs R code in a session without showing it in the Console (sidecar execute --silent). */
    runSilently(session: string, code: string): Promise<void>;
    /** resources/scripts/job-run.R */
    runnerScript: string;
    log(message: string): void;
    /** A job finished while it was watched (not one found finished after a reload). */
    finished?(job: Job): void;
    /** R asked to show the view (jobAdd's show = TRUE). */
    reveal?(): void;
}

export interface ScriptJobOptions {
    /** Given by R (jobRunScript); else made here. */
    id?: string;
    script: string;
    name?: string;
    workingDir?: string;
    encoding?: string;
    session?: string;
    rBinary: string;
    /** An .RData of the session's objects, loaded before the script. */
    importFile?: string;
    /** Where the script's objects go once it succeeds: "R_GlobalEnv", or a name for an environment. */
    exportTo?: string;
}

interface ScriptSpec {
    id: string;
    name: string;
    script: string;
    workingDir: string;
    session?: string;
    exportTo?: string;
    pid?: number;
    started: number;
}

const POLL_MS = 500;

/** An R string literal (raw string), for paths in code run in the session. */
export function rString(value: string): string {
    for (let n = 0; n < 32; n++) {
        const dashes = '-'.repeat(n);
        if (!value.includes(`)${dashes}"`)) {
            return `r"${dashes}(${value})${dashes}"`;
        }
    }
    throw new Error('no raw string delimiter fits');
}

/** The code that copies a finished job's objects into its session. */
export function exportCode(file: string, target: string): string {
    const f = rString(file);
    if (target === 'R_GlobalEnv') {
        return `local({ load(${f}, envir = globalenv()); unlink(${f}) })`;
    }
    return `assign(${rString(target)}, local({ e <- new.env(); load(${f}, envir = e); unlink(${f}); e }), envir = globalenv())`;
}

export class JobsService {
    readonly jobs = new Map<string, Job>();
    private readonly logs = new Map<string, string>();
    private readonly logOffsets = new Map<string, number>();
    private readonly eventOffsets = new Map<string, number>();
    private readonly eventRest = new Map<string, string>();
    private readonly processes = new Map<string, number>();
    private readonly stopping = new Set<string>();
    private readonly changeListeners = new Set<() => void>();
    private readonly outputListeners = new Set<(id: string, text: string) => void>();
    private timer: NodeJS.Timeout | undefined;
    private polling = false;
    private readonly activatedAt = Date.now();

    constructor(private readonly host: JobsHost) {}

    get jobsDir(): string {
        return path.join(this.host.storageDir(), 'jobs');
    }

    onDidChange(listener: () => void): { dispose(): void } {
        this.changeListeners.add(listener);
        return { dispose: () => this.changeListeners.delete(listener) };
    }

    onOutput(listener: (id: string, text: string) => void): { dispose(): void } {
        this.outputListeners.add(listener);
        return { dispose: () => this.outputListeners.delete(listener) };
    }

    log(id: string): string {
        return this.logs.get(id) ?? '';
    }

    /** Finds the script jobs of an earlier window, then follows everything. */
    start(): void {
        this.restore();
        this.timer = setInterval(() => void this.poll(), POLL_MS);
    }

    dispose(): void {
        if (this.timer) {
            clearInterval(this.timer);
        }
    }

    private changed(): void {
        for (const l of this.changeListeners) {
            l();
        }
    }

    private output(id: string, text: string): void {
        if (!text) {
            return;
        }
        this.logs.set(id, appendLog(this.logs.get(id) ?? '', text));
        for (const l of this.outputListeners) {
            l(id, text);
        }
    }

    private setState(job: Job, state: JobState, when = Date.now(), live = true): void {
        if (job.state === state) {
            return;
        }
        job.state = state;
        if (FINISHED.has(state)) {
            job.ended ??= when;
            this.writeSessionState(job);
            if (live) {
                this.host.finished?.(job);
            }
        }
    }

    /** For rstudioapi::jobGetState() in the job's session (jobs.R reads it). */
    private writeSessionState(job: Job): void {
        if (job.kind !== 'script' || !job.session) {
            return;
        }
        void this.host.sessions().then((sessions) => {
            const s = sessions.find((x) => x.name === job.session);
            if (s) {
                try {
                    fs.mkdirSync(path.join(s.dir, 'jobs'), { recursive: true });
                    fs.writeFileSync(path.join(s.dir, 'jobs', `${job.id}.state`), job.state);
                } catch {
                    // the session is going
                }
            }
        });
    }

    /** Starts a script job. */
    runScript(opts: ScriptJobOptions): Job {
        const id = opts.id ?? `job-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
        const dir = path.join(this.jobsDir, id);
        fs.mkdirSync(dir, { recursive: true });
        const workingDir = opts.workingDir ?? path.dirname(opts.script);
        const name = opts.name ?? path.basename(opts.script);
        const exportFile = opts.exportTo ? path.join(dir, 'export.RData') : '';
        const out = fs.openSync(path.join(dir, 'output.log'), 'a');
        let pid: number | undefined;
        try {
            const child = spawn(opts.rBinary, ['--no-echo', '--no-restore', '--no-save', '-f', this.host.runnerScript], {
                cwd: workingDir,
                detached: true,
                stdio: ['ignore', out, out],
                env: {
                    ...process.env,
                    KRARKODE_JOB_SCRIPT: opts.script,
                    KRARKODE_JOB_DIR: workingDir,
                    KRARKODE_JOB_IMPORT: opts.importFile ?? '',
                    KRARKODE_JOB_EXPORT: exportFile,
                    KRARKODE_JOB_RESULT: path.join(dir, 'result'),
                    KRARKODE_JOB_ENCODING: opts.encoding && opts.encoding !== 'unknown' ? opts.encoding : '',
                    // Its output shows in a terminal: cli's colours.
                    R_CLI_NUM_COLORS: process.env.R_CLI_NUM_COLORS ?? '256',
                },
            });
            pid = child.pid;
            child.on('error', (err) => {
                fs.appendFileSync(path.join(dir, 'output.log'), `krarkode: could not start R (${opts.rBinary}): ${err.message}\n`);
                fs.writeFileSync(path.join(dir, 'result'), 'failed');
            });
            child.on('exit', () => {
                this.processes.delete(id);
                void this.poll();
            });
            child.unref();
        } finally {
            fs.closeSync(out);
        }
        const spec: ScriptSpec = {
            id,
            name,
            script: opts.script,
            workingDir,
            session: opts.session,
            exportTo: opts.exportTo || undefined,
            pid,
            started: Date.now(),
        };
        fs.writeFileSync(path.join(dir, 'spec.json'), JSON.stringify(spec));
        if (pid) {
            this.processes.set(id, pid);
        }
        const job: Job = { id, name, kind: 'script', session: opts.session, state: 'running', started: spec.started };
        this.jobs.set(id, job);
        this.logs.set(id, '');
        this.logOffsets.set(id, 0);
        this.host.log(`Jobs: started ${id} (${opts.script}) in ${workingDir} with ${opts.rBinary}, pid ${pid}`);
        this.writeSessionState(job);
        this.changed();
        return job;
    }

    /** Can the Stop button stop it? */
    canStop(job: Job): boolean {
        if (FINISHED.has(job.state)) {
            return false;
        }
        return job.kind === 'script' ? true : (job.actions ?? []).includes('stop');
    }

    async stop(id: string): Promise<void> {
        const job = this.jobs.get(id);
        if (!job || !this.canStop(job)) {
            return;
        }
        if (job.kind === 'api') {
            if (job.session) {
                await this.host.runSilently(job.session, `get(".krarkode_job_action", envir = as.environment("tools:krarkode"))(${rString(id)}, "stop")`);
            }
            return;
        }
        this.stopping.add(id);
        try {
            fs.writeFileSync(path.join(this.jobsDir, id, 'stopped'), '');
        } catch {
            // its folder is gone
        }
        const pid = this.processes.get(id) ?? this.readSpec(id)?.pid;
        if (pid) {
            try {
                process.kill(-pid, 'SIGTERM'); // its process group: R and what it started
            } catch {
                try {
                    process.kill(pid, 'SIGTERM');
                } catch {
                    // already gone
                }
            }
        }
        await this.poll();
    }

    /** Takes a finished job off the list (a script job's folder goes too). */
    remove(id: string): void {
        const job = this.jobs.get(id);
        if (!job || !FINISHED.has(job.state)) {
            return;
        }
        this.jobs.delete(id);
        this.logs.delete(id);
        this.logOffsets.delete(id);
        if (job.kind === 'script') {
            fs.rmSync(path.join(this.jobsDir, id), { recursive: true, force: true });
        }
        this.changed();
    }

    clearFinished(): void {
        for (const job of [...this.jobs.values()]) {
            if (FINISHED.has(job.state)) {
                this.remove(job.id);
            }
        }
    }

    describe(job: Job): string {
        return describeJob(job, Date.now());
    }

    /** The line a job's terminal ends with once it is done. */
    footer(job: Job): string {
        const label = { succeeded: 'Succeeded', failed: 'Failed', cancelled: 'Stopped', idle: '', running: '' }[job.state];
        const took = job.started !== undefined && job.ended !== undefined ? ` (${formatElapsed(job.ended - job.started)})` : '';
        return label ? `\n\x1b[2m-- ${label}${took} --\x1b[0m\n` : '';
    }

    private readSpec(id: string): ScriptSpec | undefined {
        try {
            return JSON.parse(fs.readFileSync(path.join(this.jobsDir, id, 'spec.json'), 'utf8')) as ScriptSpec;
        } catch {
            return undefined;
        }
    }

    private restore(): void {
        this.adopt();
        this.pollScriptJobs(false);
        this.changed();
    }

    /**
     * Lists the script jobs in the jobs folder this window doesn't know yet: after a
     * reload, its jobs; and live, a job another extension host of this project ran. After
     * a browser reload code-server keeps the old window's extension host for a while, and
     * either may claim an R-requested job first (handleEvent).
     */
    private adopt(): void {
        let ids: string[] = [];
        try {
            ids = fs.readdirSync(this.jobsDir);
        } catch {
            return;
        }
        for (const id of ids) {
            const spec = this.readSpec(id);
            if (!spec || this.jobs.has(id)) {
                continue;
            }
            const job: Job = { id, name: spec.name, kind: 'script', session: spec.session, state: 'running', started: spec.started };
            this.jobs.set(id, job);
            // The end of its log (a long one would not fit the terminal anyway).
            const logPath = path.join(this.jobsDir, id, 'output.log');
            let size = 0;
            try {
                size = fs.statSync(logPath).size;
            } catch {
                // none yet
            }
            const from = Math.max(0, size - MAX_LOG_CHARS);
            this.logs.set(id, from > 0 ? '...\n' : '');
            this.logOffsets.set(id, from);
            if (spec.pid) {
                this.processes.set(id, spec.pid);
            }
        }
    }

    /** Reads what changed (every POLL_MS; tests call it directly). */
    async poll(): Promise<void> {
        if (this.polling) {
            return;
        }
        this.polling = true;
        try {
            const before = this.snapshot();
            this.adopt();
            this.pollScriptJobs(true);
            await this.pollSessions();
            if (this.snapshot() !== before) {
                this.changed();
            }
        } catch (err) {
            this.host.log(`Jobs: ${(err as Error).message}`);
        } finally {
            this.polling = false;
        }
    }

    private snapshot(): string {
        return [...this.jobs.values()].map((j) => `${j.id}:${j.state}:${j.status}:${j.progress?.units}`).join('|');
    }

    private pollScriptJobs(live: boolean): void {
        for (const job of this.jobs.values()) {
            if (job.kind !== 'script') {
                continue;
            }
            const dir = path.join(this.jobsDir, job.id);
            this.readLog(job.id, path.join(dir, 'output.log'));
            if (FINISHED.has(job.state)) {
                continue;
            }
            const result = readText(path.join(dir, 'result'));
            if (result === 'succeeded' || result === 'failed') {
                this.readLog(job.id, path.join(dir, 'output.log'));
                const when = mtime(path.join(dir, 'result'));
                this.setState(job, result, when, live);
                if (result === 'succeeded') {
                    void this.export(job);
                }
                continue;
            }
            const pid = this.processes.get(job.id);
            if (pid === undefined || !alive(pid)) {
                // Gone without a result: stopped (by Stop, or anything else that killed it).
                const stopped = this.stopping.has(job.id) || fs.existsSync(path.join(dir, 'stopped'));
                this.readLog(job.id, path.join(dir, 'output.log'));
                this.setState(job, stopped ? 'cancelled' : 'failed', mtime(path.join(dir, 'output.log')), live);
                this.stopping.delete(job.id);
            }
        }
    }

    private readLog(id: string, file: string): void {
        const offset = this.logOffsets.get(id) ?? 0;
        const text = readFrom(file, offset);
        if (text.bytes > 0) {
            this.logOffsets.set(id, offset + text.bytes);
            this.output(id, text.text);
        }
    }

    /** A succeeded job's objects into its session, once (export.RData goes after). */
    private async export(job: Job): Promise<void> {
        const spec = this.readSpec(job.id);
        const file = path.join(this.jobsDir, job.id, 'export.RData');
        if (!spec?.exportTo || !job.session || !fs.existsSync(file)) {
            return;
        }
        const sessions = await this.host.sessions();
        if (!sessions.some((s) => s.name === job.session)) {
            this.output(job.id, `\nkrarkode: its session "${job.session}" is gone; the results stay in ${file}\n`);
            return;
        }
        try {
            await this.host.runSilently(job.session, exportCode(file, spec.exportTo));
            this.output(job.id, `\x1b[2m(its objects, copied to ${spec.exportTo === 'R_GlobalEnv' ? 'the global environment' : spec.exportTo} in ${job.session})\x1b[0m\n`);
        } catch (err) {
            this.output(job.id, `\nkrarkode: could not copy the results to the session: ${(err as Error).message}\n`);
        }
    }

    private async pollSessions(): Promise<void> {
        const sessions = await this.host.sessions();
        for (const s of sessions) {
            const file = path.join(s.dir, 'jobs', 'events.jsonl');
            const offset = this.eventOffsets.get(file) ?? 0;
            const chunk = readFrom(file, offset);
            if (chunk.bytes === 0) {
                continue;
            }
            this.eventOffsets.set(file, offset + chunk.bytes);
            const text = (this.eventRest.get(file) ?? '') + chunk.text;
            const lines = text.split('\n');
            this.eventRest.set(file, lines.pop() ?? '');
            for (const line of lines) {
                const ev = parseEvent(line);
                if (ev) {
                    this.handleEvent(ev, s);
                }
            }
        }
    }

    private handleEvent(ev: JobEvent, session: JobSession): void {
        if (ev.type === 'run') {
            // Asked for before this window (a reload): started then, or removed since.
            if ((ev.time ?? 0) < this.activatedAt - 5000 || this.jobs.has(ev.id) || !ev.path || !session.rBinary) {
                return;
            }
            // Claimed by making its folder: one extension host runs it, never two (the
            // others list it through adopt).
            try {
                fs.mkdirSync(this.jobsDir, { recursive: true });
                fs.mkdirSync(path.join(this.jobsDir, ev.id));
            } catch {
                return;
            }
            this.runScript({
                id: ev.id,
                script: ev.path,
                name: ev.name,
                workingDir: ev.workingDir,
                encoding: ev.encoding,
                session: session.name,
                rBinary: session.rBinary,
                importFile: ev.importFile || undefined,
                exportTo: ev.exportEnv || undefined,
            });
            return;
        }
        const applied = applyEvent(this.jobs, ev, session.name, Date.now());
        if (applied.output) {
            this.output(ev.id, applied.output);
        }
        if (ev.type === 'add' && ev.show) {
            this.host.reveal?.();
        }
        if (applied.finished && applied.job && !applied.removed) {
            this.host.finished?.(applied.job);
        }
    }
}

function readText(file: string): string | undefined {
    try {
        return fs.readFileSync(file, 'utf8').trim();
    } catch {
        return undefined;
    }
}

function mtime(file: string): number {
    try {
        return fs.statSync(file).mtimeMs;
    } catch {
        return Date.now();
    }
}

/** New bytes of a file from `offset`, up to the last whole UTF-8 character. */
export function readFrom(file: string, offset: number): { text: string; bytes: number } {
    let fd: number | undefined;
    try {
        const size = fs.statSync(file).size;
        if (size <= offset) {
            return { text: '', bytes: 0 };
        }
        const length = Math.min(size - offset, 4 * 1024 * 1024);
        const buf = Buffer.alloc(length);
        fd = fs.openSync(file, 'r');
        const n = fs.readSync(fd, buf, 0, length, offset);
        let end = n;
        // Don't split a UTF-8 character: stop before an incomplete one at the end.
        let i = n - 1;
        while (i >= 0 && i >= n - 4 && (buf[i] & 0xc0) === 0x80) {
            i--;
        }
        if (i >= 0) {
            const lead = buf[i];
            const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
            if (n - i < need) {
                end = i;
            }
        }
        return { text: buf.subarray(0, end).toString('utf8'), bytes: end };
    } catch {
        return { text: '', bytes: 0 };
    } finally {
        if (fd !== undefined) {
            fs.closeSync(fd);
        }
    }
}

function alive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return (err as NodeJS.ErrnoException).code === 'EPERM';
    }
}
