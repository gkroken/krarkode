/**
 * Background jobs as the Background Jobs view shows them, built from events: a script
 * job's (krarkode starts it, in an R of its own) and the ones R reports through
 * rstudioapi's job functions (resources/scripts/jobs.R). No vscode here: unit tested.
 */

export type JobState = 'idle' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface Job {
    id: string;
    name: string;
    /** 'script': R running a file (output in its log); 'api': reported by R code. */
    kind: 'script' | 'api';
    /** The R session it belongs to (its Console's session). */
    session?: string;
    state: JobState;
    /** A status line ("Fitting model 3"), from setJobStatus. */
    status?: string;
    progress?: { units: number; total: number };
    /** Epoch ms. */
    started?: number;
    ended?: number;
    /** 'api' jobs: removed once they finish (rstudioapi's autoRemove). */
    autoRemove?: boolean;
    /** 'api' jobs: actions R can run ("stop"). */
    actions?: string[];
}

/** One line of a session's jobs/events.jsonl. */
export interface JobEvent {
    type: 'add' | 'output' | 'progress' | 'status' | 'state' | 'remove' | 'run';
    id: string;
    time?: number;
    name?: string;
    status?: string;
    total?: number;
    running?: boolean;
    autoRemove?: boolean;
    /** 'add': show the Background Jobs view. */
    show?: boolean;
    actions?: string;
    output?: string;
    error?: boolean;
    units?: number;
    add?: boolean;
    state?: string;
    // 'run': a script job R asks for (rstudioapi::jobRunScript)
    path?: string;
    encoding?: string;
    workingDir?: string;
    importFile?: string;
    exportEnv?: string;
}

export const FINISHED: ReadonlySet<JobState> = new Set(['succeeded', 'failed', 'cancelled']);

const STATES: ReadonlySet<string> = new Set(['idle', 'running', 'succeeded', 'failed', 'cancelled']);

export function parseEvent(line: string): JobEvent | undefined {
    try {
        const ev = JSON.parse(line) as JobEvent;
        return ev && typeof ev.type === 'string' && typeof ev.id === 'string' && ev.id !== '' ? ev : undefined;
    } catch {
        return undefined;
    }
}

export interface Applied {
    /** The job that changed (gone from the map if removed). */
    job?: Job;
    removed?: boolean;
    /** Output to add to the job's log. */
    output?: string;
    /** It just finished. */
    finished?: boolean;
}

/** Applies an 'api' job's event (a 'run' event is the caller's: it starts a script job). */
export function applyEvent(jobs: Map<string, Job>, ev: JobEvent, session: string | undefined, now: number): Applied {
    const time = ev.time ?? now;
    if (ev.type === 'add') {
        const job: Job = {
            id: ev.id,
            name: ev.name || 'Job',
            kind: 'api',
            session,
            state: ev.running ? 'running' : 'idle',
            status: ev.status || undefined,
            progress: ev.total && ev.total > 0 ? { units: 0, total: ev.total } : undefined,
            started: ev.running ? time : undefined,
            autoRemove: ev.autoRemove ?? true,
            actions: ev.actions ? ev.actions.split(',').filter(Boolean) : [],
        };
        jobs.set(job.id, job);
        return { job };
    }
    const job = jobs.get(ev.id);
    if (!job) {
        return {};
    }
    switch (ev.type) {
        case 'output':
            return { job, output: ev.output === undefined ? '' : ev.output.endsWith('\n') ? ev.output : `${ev.output}\n` };
        case 'progress': {
            const total = job.progress?.total ?? 0;
            const units = Math.max(0, (ev.add ? (job.progress?.units ?? 0) : 0) + (ev.units ?? 0));
            job.progress = { units: total > 0 ? Math.min(units, total) : units, total };
            if (job.state === 'idle') {
                job.state = 'running';
                job.started ??= time;
            }
            return { job };
        }
        case 'status':
            job.status = ev.status || undefined;
            return { job };
        case 'state': {
            if (!ev.state || !STATES.has(ev.state)) {
                return {};
            }
            const was = job.state;
            job.state = ev.state as JobState;
            if (job.state === 'running') {
                job.started ??= time;
            }
            const finished = FINISHED.has(job.state) && !FINISHED.has(was);
            if (finished) {
                job.ended = time;
                if (job.state === 'succeeded' && job.progress && job.progress.total > 0) {
                    job.progress.units = job.progress.total;
                }
                if (job.autoRemove) {
                    jobs.delete(job.id);
                    return { job, removed: true, finished };
                }
            }
            return { job, finished };
        }
        case 'remove':
            jobs.delete(job.id);
            return { job, removed: true };
        default:
            return {};
    }
}

/** "0:07", "12:04", "1:02:03". */
export function formatElapsed(ms: number): string {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = String(s % 60).padStart(2, '0');
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

const STATE_LABEL: Record<JobState, string> = {
    idle: 'Waiting',
    running: 'Running',
    succeeded: 'Succeeded',
    failed: 'Failed',
    cancelled: 'Stopped',
};

/** The view's line beside the job's name: "Running · 40% · 0:12 · Fitting model 3". */
export function describeJob(job: Job, now: number): string {
    const parts = [STATE_LABEL[job.state]];
    if (job.progress && job.progress.total > 0 && !FINISHED.has(job.state)) {
        parts.push(`${Math.floor((100 * job.progress.units) / job.progress.total)}%`);
    }
    if (job.started !== undefined) {
        parts.push(formatElapsed((job.ended ?? now) - job.started));
    }
    if (job.status) {
        parts.push(job.status);
    }
    return parts.join(' · ');
}

/** Bytes of a job's log kept in memory for its terminal: the end. */
export const MAX_LOG_CHARS = 2_000_000;

export function appendLog(log: string, text: string): string {
    const next = log + text;
    return next.length > MAX_LOG_CHARS ? next.slice(next.length - MAX_LOG_CHARS) : next;
}

/** Text for a terminal: LF to CRLF (a pseudoterminal needs both). */
export function toTerminal(text: string): string {
    return text.replace(/\r?\n/g, '\r\n');
}
