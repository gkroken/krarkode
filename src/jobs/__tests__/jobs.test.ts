import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, describe, expect, test } from 'vitest';
import { applyEvent, describeJob, formatElapsed, Job, parseEvent, toTerminal } from '../jobModel';
import { exportCode, JobSession, JobsService, readFrom } from '../jobsService';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'krk-jobs-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('job model', () => {
    test("an R-reported job: progress, status, and its end (autoRemove off)", () => {
        const jobs = new Map<string, Job>();
        applyEvent(jobs, { type: 'add', id: 'a', name: 'Fit', total: 10, running: true, autoRemove: false, actions: 'stop', time: 1000 }, 'R', 0);
        applyEvent(jobs, { type: 'progress', id: 'a', units: 3, add: false }, 'R', 0);
        applyEvent(jobs, { type: 'progress', id: 'a', units: 1, add: true }, 'R', 0);
        applyEvent(jobs, { type: 'status', id: 'a', status: 'model 4' }, 'R', 0);
        const job = jobs.get('a')!;
        expect(job.actions).toEqual(['stop']);
        expect(describeJob(job, 13_000)).toBe('Running · 40% · 0:12 · model 4');
        expect(applyEvent(jobs, { type: 'output', id: 'a', output: 'fitted' }, 'R', 0).output).toBe('fitted\n');
        const end = applyEvent(jobs, { type: 'state', id: 'a', state: 'succeeded', time: 61_000 }, 'R', 0);
        expect(end.finished).toBe(true);
        expect(describeJob(job, 99_000)).toBe('Succeeded · 1:00 · model 4');
    });

    test('autoRemove (the default) takes it off when it ends; unknown states and jobs are ignored', () => {
        const jobs = new Map<string, Job>();
        applyEvent(jobs, { type: 'add', id: 'b', name: 'Quick' }, undefined, 0);
        expect(applyEvent(jobs, { type: 'state', id: 'b', state: 'bogus' }, undefined, 0)).toEqual({});
        expect(applyEvent(jobs, { type: 'status', id: 'nope', status: 'x' }, undefined, 0)).toEqual({});
        expect(applyEvent(jobs, { type: 'state', id: 'b', state: 'failed' }, undefined, 0)).toMatchObject({ removed: true, finished: true });
        expect(jobs.size).toBe(0);
    });

    test('lines, times and terminal text', () => {
        expect(parseEvent('{"type":"add","id":"x"}')).toMatchObject({ type: 'add', id: 'x' });
        expect(parseEvent('{"type":"add"}')).toBeUndefined();
        expect(parseEvent('{oops')).toBeUndefined();
        expect(formatElapsed(3_723_000)).toBe('1:02:03');
        expect(toTerminal('a\nb\r\n')).toBe('a\r\nb\r\n');
        expect(exportCode('/j/x.RData', 'R_GlobalEnv')).toBe('local({ load(r"(/j/x.RData)", envir = globalenv()); unlink(r"(/j/x.RData)") })');
        expect(exportCode('/j/x.RData', 'res')).toContain('assign(r"(res)"');
    });

    test('readFrom stops before a UTF-8 character cut in two', () => {
        const f = path.join(root, 'utf8.log');
        fs.writeFileSync(f, Buffer.concat([Buffer.from('ab'), Buffer.from('ø').subarray(0, 1)]));
        expect(readFrom(f, 0)).toEqual({ text: 'ab', bytes: 2 });
        fs.appendFileSync(f, Buffer.from('ø').subarray(1));
        expect(readFrom(f, 2)).toEqual({ text: 'ø', bytes: 2 });
    });
});

/**
 * A stand-in for R: does what job-run.R would, from KRARKODE_JOB_* (FAKE_MODE: ok,
 * fail, sleep), so the service's handling of a real process is tested without R.
 */
function fakeR(): string {
    const f = path.join(root, 'fake-R');
    fs.writeFileSync(
        f,
        `#!/bin/sh
echo "> x <- 1"
echo "in $(pwd)"
[ -n "$FAKE_COUNT" ] && echo run >> "$FAKE_COUNT"
case "$FAKE_MODE" in
  fail) echo "Error: boom" >&2; echo failed > "$KRARKODE_JOB_RESULT"; exit 1 ;;
  sleep) sleep 30 ;;
esac
[ -n "$KRARKODE_JOB_EXPORT" ] && echo data > "$KRARKODE_JOB_EXPORT"
echo succeeded > "$KRARKODE_JOB_RESULT"
`,
    );
    fs.chmodSync(f, 0o755);
    return f;
}

async function until(service: JobsService, cond: () => boolean, ms = 10_000): Promise<boolean> {
    for (let t = 0; t < ms; t += 50) {
        await service.poll();
        if (cond()) {
            return true;
        }
        await new Promise((r) => setTimeout(r, 50));
    }
    return false;
}

function harness(storage: string, sessions: JobSession[] = []) {
    const finished: string[] = [];
    const silent: Array<[string, string]> = [];
    const service = new JobsService({
        storageDir: () => storage,
        sessions: async () => sessions,
        runSilently: async (s, code) => {
            silent.push([s, code]);
        },
        runnerScript: '/unused/job-run.R',
        log: () => undefined,
        finished: (job) => finished.push(`${job.id}:${job.state}`),
    });
    return { service, finished, silent };
}

describe('script jobs', () => {
    const rBin = fakeR();
    const script = path.join(root, 'work', 'fit.R');
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, 'x <- 1\n');

    test('runs in the script folder; output and result come from its files; found again after a reload', async () => {
        const storage = path.join(root, 's1');
        process.env.FAKE_MODE = 'ok';
        const { service, finished } = harness(storage);
        const job = service.runScript({ script, rBinary: rBin });
        expect(await until(service, () => job.state === 'succeeded')).toBe(true);
        expect(service.log(job.id)).toContain(`in ${path.dirname(script)}`);
        expect(finished).toEqual([`${job.id}:succeeded`]);

        // A new window: the job is found, finished, with its output; nothing is announced.
        const again = harness(storage);
        again.service.start();
        again.service.dispose();
        expect(again.service.jobs.get(job.id)).toMatchObject({ state: 'succeeded', name: 'fit.R' });
        expect(again.service.log(job.id)).toContain('> x <- 1');
        expect(again.finished).toEqual([]);

        again.service.remove(job.id);
        expect(fs.existsSync(path.join(storage, 'jobs', job.id))).toBe(false);
    });

    test('a failing script fails; Stop stops a running one', async () => {
        const storage = path.join(root, 's2');
        const { service } = harness(storage);
        process.env.FAKE_MODE = 'fail';
        const bad = service.runScript({ script, rBinary: rBin });
        process.env.FAKE_MODE = 'sleep';
        const slow = service.runScript({ script, rBinary: rBin });
        expect(await until(service, () => bad.state === 'failed')).toBe(true);
        expect(service.log(bad.id)).toContain('Error: boom');
        expect(slow.state).toBe('running');
        expect(service.canStop(slow)).toBe(true);
        await service.stop(slow.id);
        expect(await until(service, () => slow.state === 'cancelled')).toBe(true);
        expect(service.canStop(slow)).toBe(false);
    });

    test("its objects go to its session once it succeeds, through a silent run", async () => {
        const storage = path.join(root, 's3');
        process.env.FAKE_MODE = 'ok';
        const { service, silent } = harness(storage, [{ name: 'R', dir: path.join(root, 'sessR') }]);
        const job = service.runScript({ script, rBinary: rBin, session: 'R', exportTo: 'R_GlobalEnv' });
        expect(await until(service, () => silent.length > 0)).toBe(true);
        expect(silent).toEqual([['R', exportCode(path.join(storage, 'jobs', job.id, 'export.RData'), 'R_GlobalEnv')]]);
    });

    test("R's events: a reported job, and jobRunScript's run with the session's R", async () => {
        const storage = path.join(root, 's4');
        const sessionDir = path.join(root, 'sessA');
        fs.mkdirSync(path.join(sessionDir, 'jobs'), { recursive: true });
        process.env.FAKE_MODE = 'ok';
        const { service } = harness(storage, [{ name: 'A', dir: sessionDir, rBinary: rBin }]);
        const now = Date.now();
        const lines = [
            { type: 'add', id: 'api-1', name: 'Download', total: 4, running: true, autoRemove: false, time: now },
            { type: 'progress', id: 'api-1', units: 2, add: false, time: now },
            { type: 'run', id: 'run-1', path: script, name: 'Fit', workingDir: root, exportEnv: '', importFile: '', time: now },
            { type: 'run', id: 'old-1', path: script, name: 'Old', workingDir: root, time: now - 60_000 },
        ];
        fs.writeFileSync(path.join(sessionDir, 'jobs', 'events.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n{"type":"status","id":"api-1"');
        await service.poll();
        expect(service.jobs.get('api-1')).toMatchObject({ kind: 'api', session: 'A', progress: { units: 2, total: 4 } });
        expect(service.jobs.get('old-1')).toBeUndefined(); // asked for before this window
        expect(await until(service, () => service.jobs.get('run-1')?.state === 'succeeded')).toBe(true);
        expect(service.log('run-1')).toContain(`in ${root}`);
        // The cut line is read once it is whole.
        fs.appendFileSync(path.join(sessionDir, 'jobs', 'events.jsonl'), ',"status":"half way"}\n');
        await service.poll();
        expect(service.jobs.get('api-1')?.status).toBe('half way');
        expect(fs.readFileSync(path.join(sessionDir, 'jobs', 'run-1.state'), 'utf8')).toBe('succeeded');
    });

    test("two extension hosts (a reload's old one lingers): R's job runs once, and both list it", async () => {
        const storage = path.join(root, 's5');
        const sessionDir = path.join(root, 'sessB');
        fs.mkdirSync(path.join(sessionDir, 'jobs'), { recursive: true });
        process.env.FAKE_MODE = 'ok';
        const count = path.join(root, 'runs-s5');
        process.env.FAKE_COUNT = count;
        try {
            const sessions = [{ name: 'B', dir: sessionDir, rBinary: rBin }];
            const old = harness(storage, sessions).service;
            const live = harness(storage, sessions).service;
            const run = { type: 'run', id: 'run-2', path: script, name: 'Twice?', workingDir: root, exportEnv: '', importFile: '', time: Date.now() };
            fs.writeFileSync(path.join(sessionDir, 'jobs', 'events.jsonl'), JSON.stringify(run) + '\n');
            await old.poll(); // the old host claims it first
            expect(await until(live, () => live.jobs.get('run-2')?.state === 'succeeded')).toBe(true);
            expect(await until(old, () => old.jobs.get('run-2')?.state === 'succeeded')).toBe(true);
            expect(fs.readFileSync(count, 'utf8').trim().split('\n')).toEqual(['run']);
        } finally {
            delete process.env.FAKE_COUNT;
        }
    });
});
