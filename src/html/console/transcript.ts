import type { TranscriptItem, TranscriptOp } from './protocol';

/** Applies the extension's transcript changes (the same rules as consoleSession.ts). */
export function applyOps(items: TranscriptItem[], ops: TranscriptOp[]): TranscriptItem[] {
    let next = items.slice();
    for (const op of ops) {
        switch (op.op) {
            case 'push':
                next.push(op.item);
                break;
            case 'extend': {
                const last = next[next.length - 1];
                if (last?.kind === 'output') {
                    next[next.length - 1] = { kind: 'output', text: last.text + op.text };
                }
                break;
            }
            case 'set':
                if (op.index >= 0 && op.index < next.length) {
                    next[op.index] = op.item;
                }
                break;
            case 'clear':
                next = [];
                break;
        }
    }
    return next;
}

/**
 * The prompt before line `index` of input: R's "> " and "+ ", Python's ">>>" and "...".
 * `kernel` is the kernel's own first-line prompt when it isn't the usual one (R's
 * "Browse[1]>" inside browser()).
 */
export function promptFor(language: 'r' | 'python', index: number, kernel?: string): string {
    if (kernel && index === 0) {
        return kernel;
    }
    if (language === 'python') {
        return index === 0 ? '>>>' : '...';
    }
    return index === 0 ? '>' : '+';
}

/** The prompt column's width: room for Python's ">>>" or a kernel's longer prompt. */
export function promptWidth(language: 'r' | 'python', kernel?: string): string | undefined {
    if (kernel) {
        return `${Math.max(kernel.length + 1, language === 'python' ? 4 : 2)}ch`;
    }
    return language === 'python' ? '4ch' : undefined;
}

/** The prompt to show for a kernel's prompt_state: undefined when it is the usual one. */
export function kernelPrompt(input: string): string | undefined {
    const trimmed = input.trim();
    return trimmed && trimmed !== '>' && trimmed !== '>>>' ? trimmed : undefined;
}

/**
 * The Console moved from one session to another: what the new one's input box starts
 * with. A session just started (a new session, a picked R version) takes the text typed
 * but not sent in the one shown before, which keeps it too: typing while a new session
 * comes up loses nothing. Otherwise each session keeps its own draft.
 */
export function draftOnSwitch(
    drafts: Record<string, string>,
    from: string | undefined,
    to: string,
    fresh: boolean,
): string {
    const own = drafts[to] ?? '';
    if (own || !fresh || !from || from === to) {
        return own;
    }
    return drafts[from] ?? '';
}
