// One Ark session as the Console view shows it: its transcript, its status, and the
// code waiting to run. Drives a ReplClient; free of VS Code APIs, so it is unit-tested.

import type { SessionStatus, TranscriptItem, TranscriptOp } from '../html/console/protocol';
import type { CodeLocation, ReplEvent } from './replClient';
import { kernelPrompt } from '../html/console/transcript';

/** The parts of ReplClient a session uses. */
export interface ReplLike {
    execute(code: string, location?: CodeLocation): void;
    inputReply(value: string): void;
    interrupt(): void;
    dispose(): void;
}

/** A transcript longer than this (in characters) loses its oldest entries. */
export const MAX_TRANSCRIPT_CHARS = 1_000_000;

export function transcriptSize(items: TranscriptItem[]): number {
    let n = 0;
    for (const item of items) {
        n += itemSize(item);
    }
    return n;
}

function itemSize(item: TranscriptItem): number {
    switch (item.kind) {
        case 'input':
            return item.code.length;
        case 'output':
        case 'info':
            return item.text.length;
        case 'prompt':
            return item.prompt.length + (item.answer?.length ?? 0);
    }
}

/** "R version 4.5.3 (2026-03-11)" → "R 4.5.3" */
export function shortVersion(version: string | null | undefined): string | undefined {
    const m = version ? /R version (\S+)/.exec(version) : null;
    return m ? `R ${m[1]}` : version || undefined;
}

export interface SessionListener {
    /** Changes to the transcript, in order. */
    ops(ops: TranscriptOp[]): void;
    /** The transcript was replaced (trimmed, restored): send it whole. */
    reset(): void;
    /** Status, version or queue length changed. */
    state(): void;
}

export class ConsoleSession {
    status: SessionStatus = 'starting';
    version: string | undefined;
    /** The kernel's prompt when it isn't the usual one (R's "Browse[1]>" in browser()). */
    prompt: string | undefined;
    private readonly queue: { code: string; location?: CodeLocation }[] = [];
    private client: ReplLike | undefined;

    constructor(
        readonly name: string,
        public items: TranscriptItem[],
        private readonly listener: SessionListener,
        private readonly maxChars = MAX_TRANSCRIPT_CHARS,
    ) {}

    get queued(): number {
        return this.queue.length;
    }

    get isConnected(): boolean {
        return this.client !== undefined && this.status !== 'exited';
    }

    /** A new console process for this session (first attach, or after it exited). */
    attach(client: ReplLike): void {
        this.client?.dispose();
        this.client = client;
        this.status = 'starting';
        this.listener.state();
    }

    detach(): void {
        this.client?.dispose();
        this.client = undefined;
        this.queue.length = 0;
        this.status = 'exited';
        this.listener.state();
    }

    /** Runs code now, or after what is running and queued. */
    execute(code: string, location?: CodeLocation): void {
        if (this.status === 'idle' && this.queue.length === 0) {
            this.run(code, location);
        } else {
            this.queue.push({ code, location });
            this.listener.state();
        }
    }

    private run(code: string, location?: CodeLocation): void {
        this.status = 'busy';
        this.apply([{ op: 'push', item: { kind: 'input', code, ...(this.prompt ? { prompt: this.prompt } : {}) } }]);
        this.listener.state();
        if (location) {
            this.client?.execute(code, location);
        } else {
            this.client?.execute(code);
        }
    }

    private runNext(): void {
        const next = this.queue.shift();
        if (next !== undefined) {
            this.run(next.code, next.location);
        } else {
            this.listener.state();
        }
    }

    private openPromptIndex(): number {
        for (let i = this.items.length - 1; i >= 0; i--) {
            const item = this.items[i];
            if (item.kind === 'prompt' && item.state === 'open') {
                return i;
            }
        }
        return -1;
    }

    private closePrompt(state: 'answered' | 'cancelled', answer?: string): boolean {
        const index = this.openPromptIndex();
        if (index < 0) {
            return false;
        }
        const item = this.items[index] as Extract<TranscriptItem, { kind: 'prompt' }>;
        // A password is never kept, not even in the transcript.
        const kept = item.password ? undefined : answer;
        this.apply([{ op: 'set', index, item: { ...item, state, answer: kept } }]);
        return true;
    }

    inputReply(value: string): void {
        if (this.closePrompt('answered', value)) {
            this.client?.inputReply(value);
        }
    }

    /** Interrupts what is running and drops the queue. */
    interrupt(): void {
        this.queue.length = 0;
        this.listener.state();
        this.client?.interrupt();
    }

    /** Empties the transcript, except a prompt R is still waiting on. */
    clear(): void {
        const open = this.openPromptIndex();
        const keep = open >= 0 ? this.items[open] : undefined;
        this.apply([{ op: 'clear' }, ...(keep ? [{ op: 'push' as const, item: keep }] : [])]);
    }

    info(text: string, tone?: 'error' | 'muted'): void {
        this.apply([{ op: 'push', item: { kind: 'info', text, tone } }]);
    }

    handleEvent(event: ReplEvent): void {
        switch (event.type) {
            case 'ready':
                this.version = shortVersion(event.r_version ?? event.version);
                this.status = 'idle';
                this.runNext();
                break;
            case 'output': {
                const last = this.items[this.items.length - 1];
                if (last?.kind === 'output') {
                    this.apply([{ op: 'extend', text: event.text }]);
                } else {
                    this.apply([{ op: 'push', item: { kind: 'output', text: event.text } }]);
                }
                break;
            }
            case 'done':
                this.closePrompt('cancelled');
                this.status = 'idle';
                this.runNext();
                break;
            case 'input_request':
                this.closePrompt('cancelled');
                this.apply([
                    { op: 'push', item: { kind: 'prompt', prompt: event.prompt, password: event.password, state: 'open' } },
                ]);
                break;
            case 'input_cancelled':
                this.closePrompt('cancelled');
                break;
            case 'prompt': {
                const prompt = kernelPrompt(event.input);
                if (prompt !== this.prompt) {
                    this.prompt = prompt;
                    this.listener.state();
                }
                break;
            }
            case 'disconnected':
                this.closePrompt('cancelled');
                this.info(event.message, 'error');
                this.toExited();
                break;
            case 'exit':
                if (this.status !== 'exited') {
                    this.closePrompt('cancelled');
                    this.info(`The console stopped (exit code ${event.code ?? 'unknown'}).`, 'error');
                    this.toExited();
                }
                break;
        }
    }

    private toExited(): void {
        this.status = 'exited';
        this.prompt = undefined;
        this.queue.length = 0;
        this.client = undefined;
        this.listener.state();
    }

    /** Applies ops to the transcript and passes them on; trims a transcript grown too long. */
    private apply(ops: TranscriptOp[]): void {
        for (const op of ops) {
            switch (op.op) {
                case 'push':
                    this.items.push(op.item);
                    break;
                case 'extend': {
                    const last = this.items[this.items.length - 1];
                    if (last?.kind === 'output') {
                        this.items[this.items.length - 1] = { kind: 'output', text: last.text + op.text };
                    }
                    break;
                }
                case 'set':
                    this.items[op.index] = op.item;
                    break;
                case 'clear':
                    this.items = [];
                    break;
            }
        }
        if (transcriptSize(this.items) > this.maxChars) {
            this.items = trimTranscript(this.items, this.maxChars);
            this.listener.reset();
        } else {
            this.listener.ops(ops);
        }
    }
}

/** Drops the oldest entries (and the start of a huge last output) to about 80% of max. */
export function trimTranscript(items: TranscriptItem[], maxChars: number): TranscriptItem[] {
    const target = Math.floor(maxChars * 0.8);
    const kept: TranscriptItem[] = [];
    let size = 0;
    for (let i = items.length - 1; i >= 0; i--) {
        const item = items[i];
        const n = itemSize(item);
        if (size + n > target) {
            if (kept.length === 0 && item.kind === 'output') {
                kept.unshift({ kind: 'output', text: item.text.slice(item.text.length - target) });
            }
            break;
        }
        kept.unshift(item);
        size += n;
    }
    kept.unshift({ kind: 'info', text: 'Earlier output was dropped.', tone: 'muted' });
    return kept;
}
