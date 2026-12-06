import { describe, expect, test } from 'vitest';
import type { ReplEvent } from '../../console/replClient';
import { NotebookKernel } from '../notebookKernel';
import type { JupyterOutput } from '../outputs';

/** A kernel whose ReplClient is a fake that answers like Ark: an interrupt abandons the
 * statement, writes "\n" to stderr and runs the rest of the cell, with no error. */
function arkLikeKernel() {
    const kernel = Object.create(NotebookKernel.prototype) as NotebookKernel;
    const state = kernel as unknown as Record<string, unknown>;
    const emit = (event: ReplEvent) => (state.running as ((e: ReplEvent) => void) | undefined)?.(event);
    const sent: string[] = [];
    Object.assign(state, {
        queue: Promise.resolve(),
        dead: false,
        interrupted: false,
        onDeathListeners: [],
        log: () => undefined,
        client: {
            execute: (code: string) => {
                sent.push(`execute ${code}`);
                if (code === 'ok') {
                    setTimeout(() => {
                        emit({ type: 'cell_output', output: { output_type: 'stream', name: 'stdout', text: 'fine\n' } });
                        emit({ type: 'done' });
                    });
                }
                if (code === 'ask') {
                    setTimeout(() => emit({ type: 'input_request', prompt: 'Again: ', password: false }));
                }
            },
            interrupt: () => {
                sent.push('interrupt');
                setTimeout(() => {
                    emit({ type: 'cell_output', output: { output_type: 'stream', name: 'stderr', text: '\n' } });
                    emit({ type: 'cell_output', output: { output_type: 'stream', name: 'stdout', text: 'not reached\n' } });
                    emit({ type: 'done' });
                });
            },
            inputReply: (value: string) => sent.push(`reply ${value}`),
        },
    });
    return { kernel, sent };
}

function sink(answer?: string) {
    const outputs: JupyterOutput[] = [];
    return {
        outputs,
        sink: {
            executionCount: () => undefined,
            output: (o: JupyterOutput) => outputs.push(o),
            input: async () => answer,
        },
    };
}

describe('NotebookKernel', () => {
    test('a cell that finishes without error succeeds', async () => {
        const { kernel } = arkLikeKernel();
        await expect(kernel.execute('ok', sink().sink)).resolves.toBe(true);
    });

    test('an interrupted cell fails even when the kernel sends no error (krarkode-6d1439d-F1)', async () => {
        const { kernel } = arkLikeKernel();
        const { sink: s, outputs } = sink();
        const run = kernel.execute('slow', s);
        await new Promise((r) => setTimeout(r, 5));
        kernel.interrupt();
        await expect(run).resolves.toBe(false);
        expect(outputs.at(-1)).toEqual({ output_type: 'stream', name: 'stderr', text: 'Interrupted.\n' });
        // The next cell is not counted as interrupted.
        await expect(kernel.execute('ok', sink().sink)).resolves.toBe(true);
    });

    test('a cancelled input box interrupts the cell and fails it', async () => {
        const { kernel, sent } = arkLikeKernel();
        await expect(kernel.execute('ask', sink(undefined).sink)).resolves.toBe(false);
        expect(sent).toEqual(['execute ask', 'interrupt']);
    });

    test('an interrupt with no cell running fails nothing', async () => {
        const { kernel } = arkLikeKernel();
        (kernel as unknown as { client: { interrupt: () => void } }).client.interrupt = () => undefined;
        kernel.interrupt();
        await expect(kernel.execute('ok', sink().sink)).resolves.toBe(true);
    });
});
