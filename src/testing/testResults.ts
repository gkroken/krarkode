/**
 * Turns the events testthat-run.R writes into Test Explorer results. Kept apart from
 * VS Code (a sink takes the results) so it can be tested on its own.
 *
 * A test's outcome is settled when it ends, not at its first expectation: a test whose
 * first expectation passes and whose second fails is failed. A describe() block takes
 * the worst outcome of what ran inside it.
 */

export interface RunEvent {
    type: 'start_file' | 'start_test' | 'result' | 'end_test' | 'end' | 'fatal' | 'missing';
    file?: string | null;
    test?: string | null;
    kind?: 'success' | 'failure' | 'error' | 'skip' | 'warning';
    message?: string | null;
    line?: number | null;
    col?: number | null;
    package?: string;
    /** When it happened, in milliseconds (start_test, end_test). */
    time?: number;
}

export interface ResultMessage {
    text: string;
    /** Where it happened: an absolute path, 1-based line and column. */
    file?: string;
    line?: number;
    col?: number;
}

export type Outcome = 'passed' | 'failed' | 'errored' | 'skipped';

export interface ResultSink<T> {
    /** The listed test called name (testthat's "a / b" for nested ones) in file. */
    find(file: string, name: string): T | undefined;
    /** A test the parser couldn't list (its name is an expression): added for this run. */
    add(file: string, name: string, line?: number): T | undefined;
    /** The test file's own item: errors outside any test go there. */
    fileItem(file: string): T | undefined;
    started(item: T): void;
    finished(item: T, outcome: Outcome, messages: ResultMessage[], durationMs: number): void;
    output(text: string, item?: T): void;
}

const rank: Record<Outcome, number> = { skipped: 0, passed: 1, failed: 2, errored: 3 };
const worst = (a: Outcome | undefined, b: Outcome | undefined): Outcome | undefined =>
    a === undefined ? b : b === undefined ? a : rank[a] >= rank[b] ? a : b;

interface Running<T> {
    item: T | undefined;
    started: number;
    /** started is R's clock (from start_test), not ours. */
    clock: boolean;
    kinds: string[];
    messages: ResultMessage[];
    firstLine?: number;
}

export class RunRecorder<T> {
    private file = '';
    private running = new Map<string, Running<T>>();
    private outcomes = new Map<string, Outcome>();
    private touched = new Set<T>();
    private done = new Set<T>();
    private sawEnd = false;
    private fatal: string | undefined;
    private missing: string | undefined;

    constructor(
        private readonly sink: ResultSink<T>,
        private readonly now: () => number = () => Date.now(),
    ) {}

    /** The test whose output this is: the innermost one running. */
    get current(): T | undefined {
        const names = [...this.running.keys()];
        return names.length ? this.running.get(names[names.length - 1])?.item : undefined;
    }

    handle(ev: RunEvent): void {
        switch (ev.type) {
            case 'start_file':
                this.file = ev.file ?? '';
                return;
            case 'start_test':
                this.start(ev.test ?? '', ev.time);
                return;
            case 'result':
                this.result(ev);
                return;
            case 'end_test':
                this.settle(ev.test ?? '', ev.time);
                return;
            case 'end':
                this.sawEnd = true;
                return;
            case 'fatal':
                this.fatal = ev.message ?? 'The tests stopped with an error.';
                return;
            case 'missing':
                this.missing = ev.package ?? 'testthat';
                return;
        }
    }

    /** testthat wasn't installed (the package's name), if so. */
    get missingPackage(): string | undefined {
        return this.missing;
    }

    /** Whether testthat finished: its reporter's end, with no error outside the tests. */
    get completed(): boolean {
        return this.sawEnd && this.fatal === undefined;
    }

    /** Items that got a result. */
    get finishedItems(): ReadonlySet<T> {
        return this.done;
    }

    /**
     * After the process exits: tests still running are errored with why R stopped (the
     * error, or what it printed last), and returns that reason if the run didn't finish.
     */
    finish(stderrTail: string): string | undefined {
        if (this.completed) {
            return undefined;
        }
        const why =
            this.missing !== undefined
                ? `${this.missing} isn't installed in this R.`
                : (this.fatal ?? (stderrTail.trim() || 'R stopped before the tests finished.'));
        for (const name of [...this.running.keys()].reverse()) {
            const r = this.running.get(name)!;
            this.running.delete(name);
            if (r.item !== undefined && !this.done.has(r.item)) {
                this.done.add(r.item);
                this.sink.finished(r.item, 'errored', [{ text: why }], this.now() - r.started);
            }
        }
        return why;
    }

    private itemFor(name: string, line?: number): T | undefined {
        const found = this.sink.find(this.file, name);
        if (found !== undefined) {
            return found;
        }
        if (name.startsWith('(code run outside')) {
            return this.sink.fileItem(this.file);
        }
        return this.sink.add(this.file, name, line);
    }

    private start(name: string, time?: number): void {
        const item = this.sink.find(this.file, name);
        this.running.set(name, { item, started: time ?? this.now(), clock: time !== undefined, kinds: [], messages: [] });
        if (item !== undefined) {
            this.touched.add(item);
            this.sink.started(item);
        }
    }

    private result(ev: RunEvent): void {
        const name = ev.test ?? '';
        let r = this.running.get(name);
        const outside = r === undefined;
        if (r === undefined) {
            // A result outside any test (an error at the top of a file).
            r = { item: undefined, started: this.now(), clock: false, kinds: [], messages: [] };
            this.running.set(name, r);
        }
        if (r.item === undefined) {
            r.item = this.itemFor(name, ev.line ?? undefined);
            if (r.item !== undefined && !this.touched.has(r.item)) {
                this.touched.add(r.item);
                this.sink.started(r.item);
            }
        }
        const kind = ev.kind ?? 'success';
        r.kinds.push(kind);
        r.firstLine ??= ev.line ?? undefined;
        if (kind !== 'success' && ev.message) {
            const msg: ResultMessage = { text: ev.message };
            if (ev.file) {
                msg.file = ev.file;
                msg.line = ev.line ?? undefined;
                msg.col = ev.col ?? undefined;
            }
            if (kind === 'warning' || kind === 'skip') {
                const at = ev.line ? ` (line ${ev.line})` : '';
                this.sink.output(`${kind === 'warning' ? 'Warning' : 'Skipped'}${at}: ${ev.message}\r\n`, r.item);
                if (kind === 'skip') {
                    r.messages.push(msg);
                }
            } else {
                r.messages.push(msg);
            }
        }
        if (outside) {
            // A result outside a test has no end_test of its own: settle it now.
            this.settle(name);
        }
    }

    private settle(name: string, time?: number): void {
        const r = this.running.get(name);
        if (r === undefined) {
            return;
        }
        this.running.delete(name);
        let own: Outcome | undefined;
        if (r.kinds.includes('error')) {
            own = 'errored';
        } else if (r.kinds.includes('failure')) {
            own = 'failed';
        } else if (r.kinds.some((k) => k === 'success' || k === 'warning')) {
            own = 'passed';
        } else if (r.kinds.length) {
            own = 'skipped';
        }
        let inner: Outcome | undefined;
        const prefix = `${this.file}\u0000${name} / `;
        for (const [key, outcome] of this.outcomes) {
            if (key.startsWith(prefix)) {
                inner = worst(inner, outcome);
            }
        }
        const outcome = worst(own, inner) ?? 'skipped';
        this.outcomes.set(`${this.file}\u0000${name}`, outcome);
        if (r.item !== undefined && !this.done.has(r.item)) {
            this.done.add(r.item);
            const ms = r.clock && time !== undefined ? time - r.started : this.now() - r.started;
            this.sink.finished(r.item, outcome, outcome === 'passed' ? [] : r.messages, Math.max(0, ms));
        }
    }
}

/** Splits text into whole lines, keeping a trailing partial line for next time. */
export class LineBuffer {
    private rest = '';

    push(chunk: string): string[] {
        const text = this.rest + chunk;
        const lines = text.split('\n');
        this.rest = lines.pop() ?? '';
        return lines.filter((l) => l.trim() !== '');
    }

    flush(): string[] {
        const last = this.rest;
        this.rest = '';
        return last.trim() ? [last] : [];
    }
}
