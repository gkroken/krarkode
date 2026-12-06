import { describe, expect, test } from 'vitest';
import { cellOutput, ERROR, itemOf, STDERR, STDOUT } from '../outputs';

const text = (data: Uint8Array) => new TextDecoder().decode(data);

describe('notebook outputs', () => {
    test('a stream is stdout or stderr text', () => {
        const out = cellOutput({ output_type: 'stream', name: 'stderr', text: 'warn\n' })!;
        expect(out.items.map((i) => [i.mime, text(i.data)])).toEqual([[STDERR, 'warn\n']]);
        expect(out.metadata).toEqual({ outputType: 'stream' });
        expect(cellOutput({ output_type: 'stream', name: 'stdout', text: ['a', 'b'] })!.items[0].mime).toBe(STDOUT);
    });

    test('a display keeps every mime type: images decoded, JSON as JSON, text as text', () => {
        const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
        const out = cellOutput({
            output_type: 'display_data',
            data: {
                'image/png': png + '\n',
                'text/plain': ['<Figure ', 'size>'],
                'application/vnd.plotly.v1+json': { data: [] },
            },
            metadata: { 'image/png': { width: 400 } },
            display_id: 'd1',
        })!;
        const byMime = Object.fromEntries(out.items.map((i) => [i.mime, i.data]));
        expect(Array.from(byMime['image/png'])).toEqual([0x89, 0x50, 0x4e, 0x47]);
        expect(text(byMime['text/plain'])).toBe('<Figure size>');
        expect(JSON.parse(text(byMime['application/vnd.plotly.v1+json']))).toEqual({ data: [] });
        // What the ipynb serializer writes back on save.
        expect(out.metadata).toEqual({
            outputType: 'display_data',
            metadata: { 'image/png': { width: 400 } },
            transient: { display_id: 'd1' },
        });
    });

    test('an execute_result carries its execution count', () => {
        const out = cellOutput({ output_type: 'execute_result', execution_count: 3, data: { 'text/plain': '[1] 2' } })!;
        expect(out.metadata).toEqual({ outputType: 'execute_result', metadata: {}, executionCount: 3 });
        expect(text(out.items[0].data)).toBe('[1] 2');
    });

    test('an error keeps its traceback for the renderer and for saving', () => {
        const out = cellOutput({ output_type: 'error', ename: 'ValueError', evalue: 'bad', traceback: ['\u001b[31mtb1', 'tb2'] })!;
        expect(out.items[0].mime).toBe(ERROR);
        expect(JSON.parse(text(out.items[0].data))).toEqual({ name: 'ValueError', message: 'bad', stack: '\u001b[31mtb1\ntb2' });
        expect(out.metadata).toEqual({
            outputType: 'error',
            originalError: { ename: 'ValueError', evalue: 'bad', traceback: ['\u001b[31mtb1', 'tb2'] },
        });
    });

    test('clear_output is not an output', () => {
        expect(cellOutput({ output_type: 'clear_output', wait: true })).toBeUndefined();
    });

    test('a non-string value of a text mime type is JSON', () => {
        expect(text(itemOf('text/plain', 3).data)).toBe('3');
    });
});
