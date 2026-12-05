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

/** The prompt before line `index` of input: R's "> " and "+ ", Python's ">>>" and "...". */
export function promptFor(language: 'r' | 'python', index: number): string {
    if (language === 'python') {
        return index === 0 ? '>>>' : '...';
    }
    return index === 0 ? '>' : '+';
}
