import { describe, expect, test } from 'vitest';
import { LineBuffer, Outcome, ResultMessage, ResultSink, RunEvent, RunRecorder } from '../testResults';

const DIR = '/pkg/tests/testthat';

/** A sink over named items: "file::name"; records what the recorder does. */
function sink(listed: string[]) {
    const log: string[] = [];
    const results = new Map<string, { outcome: Outcome; messages: ResultMessage[] }>();
    const output: Array<[string, string | undefined]> = [];
    const durations = new Map<string, number>();
    const s: ResultSink<string> = {
        find: (file, name) => (listed.includes(`${file}::${name}`) ? `${file}::${name}` : undefined),
        add: (file, name) => `${file}::${name} (added)`,
        fileItem: (file) => file,
        started: (item) => log.push(`start ${item}`),
        finished: (item, outcome, messages, ms) => {
            log.push(`${outcome} ${item}`);
            results.set(item, { outcome, messages });
            durations.set(item, ms);
        },
        output: (text, item) => output.push([text, item]),
    };
    return { s, log, results, output, durations };
}

const ok = (test: string, line = 2): RunEvent => ({ type: 'result', test, kind: 'success', file: `${DIR}/test-a.R`, line, col: 3 });
const res = (test: string, kind: RunEvent['kind'], message: string, line: number): RunEvent => ({
    type: 'result',
    test,
    kind,
    message,
    file: `${DIR}/test-a.R`,
    line,
    col: 3,
});

describe('RunRecorder', () => {
    test("a test's outcome is settled at its end: a later failure fails it", () => {
        const { s, log, results } = sink(['test-a.R::mean']);
        const r = new RunRecorder(s);
        for (const ev of [
            { type: 'start_file', file: 'test-a.R' },
            { type: 'start_test', test: 'mean' },
            ok('mean'),
            res('mean', 'failure', 'Expected 1 to equal 2.', 8),
            { type: 'end_test', test: 'mean' },
            { type: 'end' },
        ] as RunEvent[]) {
            r.handle(ev);
        }
        expect(log).toEqual(['start test-a.R::mean', 'failed test-a.R::mean']);
        expect(results.get('test-a.R::mean')!.messages).toEqual([
            { text: 'Expected 1 to equal 2.', file: `${DIR}/test-a.R`, line: 8, col: 3 },
        ]);
        expect(r.finish('')).toBeUndefined();
    });

    test('errors beat failures; skips alone skip; warnings pass but are shown', () => {
        const { s, results, output } = sink(['test-a.R::e', 'test-a.R::s', 'test-a.R::w']);
        const r = new RunRecorder(s);
        r.handle({ type: 'start_file', file: 'test-a.R' });
        for (const [name, evs] of [
            ['e', [res('e', 'failure', 'f', 3), res('e', 'error', 'boom', 4)]],
            ['s', [res('s', 'skip', 'Reason: not today', 6)]],
            ['w', [res('w', 'warning', 'careful', 9), ok('w', 10)]],
        ] as Array<[string, RunEvent[]]>) {
            r.handle({ type: 'start_test', test: name });
            evs.forEach((e) => r.handle(e));
            r.handle({ type: 'end_test', test: name });
        }
        expect(results.get('test-a.R::e')!.outcome).toBe('errored');
        expect(results.get('test-a.R::e')!.messages.map((m) => m.text)).toEqual(['f', 'boom']);
        expect(results.get('test-a.R::s')!.outcome).toBe('skipped');
        expect(results.get('test-a.R::w')).toEqual({ outcome: 'passed', messages: [] });
        expect(output).toContainEqual(['Warning (line 9): careful\r\n', 'test-a.R::w']);
    });

    test('a describe() takes the worst of what ran inside it', () => {
        const { s, results } = sink(['test-a.R::m', 'test-a.R::m / ok', 'test-a.R::m / bad']);
        const r = new RunRecorder(s);
        for (const ev of [
            { type: 'start_file', file: 'test-a.R' },
            { type: 'start_test', test: 'm' },
            { type: 'start_test', test: 'm / ok' },
            ok('m / ok'),
            { type: 'end_test', test: 'm / ok' },
            { type: 'start_test', test: 'm / bad' },
            res('m / bad', 'failure', 'no', 5),
            { type: 'end_test', test: 'm / bad' },
            { type: 'end_test', test: 'm' },
        ] as RunEvent[]) {
            r.handle(ev);
        }
        expect(results.get('test-a.R::m / ok')!.outcome).toBe('passed');
        expect(results.get('test-a.R::m / bad')!.outcome).toBe('failed');
        expect(results.get('test-a.R::m')!.outcome).toBe('failed');
    });

    test('a test the parser missed is added; output goes to the test running', () => {
        const { s, results } = sink([]);
        const r = new RunRecorder(s);
        r.handle({ type: 'start_file', file: 'test-a.R' });
        r.handle({ type: 'start_test', test: 'dynamic' });
        expect(r.current).toBeUndefined();
        r.handle(ok('dynamic', 12));
        expect(r.current).toBe('test-a.R::dynamic (added)');
        r.handle({ type: 'end_test', test: 'dynamic' });
        expect(results.get('test-a.R::dynamic (added)')!.outcome).toBe('passed');
    });

    test('an error outside any test errors the file', () => {
        const { s, results } = sink([]);
        const r = new RunRecorder(s);
        r.handle({ type: 'start_file', file: 'test-a.R' });
        r.handle(res('(code run outside of `test_that()`)', 'error', 'object not found', 1));
        expect(results.get('test-a.R')!.outcome).toBe('errored');
    });

    test('R stopping mid-run errors what was running with why', () => {
        const { s, results } = sink(['test-a.R::slow']);
        const r = new RunRecorder(s);
        r.handle({ type: 'start_file', file: 'test-a.R' });
        r.handle({ type: 'start_test', test: 'slow' });
        expect(r.finish('Killed\n')).toBe('Killed');
        expect(results.get('test-a.R::slow')).toEqual({ outcome: 'errored', messages: [{ text: 'Killed' }] });
    });

    test("a package that doesn't load: the fatal error is the reason", () => {
        const { s } = sink([]);
        const r = new RunRecorder(s);
        r.handle({ type: 'fatal', message: 'Failed to load R/totals.R' });
        expect(r.completed).toBe(false);
        expect(r.finish('noise')).toBe('Failed to load R/totals.R');
    });

    test('testthat missing', () => {
        const r = new RunRecorder(sink([]).s);
        r.handle({ type: 'missing', package: 'testthat' });
        expect(r.missingPackage).toBe('testthat');
        expect(r.finish('')).toBe("testthat isn't installed in this R.");
    });
});

test("durations are R's: from start_test's time to end_test's", () => {
    const { s, durations } = sink(['test-a.R::t']);
    const r = new RunRecorder(s, () => 999_999);
    r.handle({ type: 'start_file', file: 'test-a.R' });
    r.handle({ type: 'start_test', test: 't', time: 1000.5 });
    r.handle(ok('t'));
    r.handle({ type: 'end_test', test: 't', time: 1042 });
    expect(durations.get('test-a.R::t')).toBe(41.5);
});

describe('LineBuffer', () => {
    test('keeps a partial line until it is complete', () => {
        const b = new LineBuffer();
        expect(b.push('{"a":1}\n{"b"')).toEqual(['{"a":1}']);
        expect(b.push(':2}\n')).toEqual(['{"b":2}']);
        expect(b.push('{"c":3}')).toEqual([]);
        expect(b.flush()).toEqual(['{"c":3}']);
    });
});
