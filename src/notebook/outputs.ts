// Jupyter outputs (as the sidecar's notebook mode sends them, nbformat's shape) to the
// items and metadata of a VS Code notebook cell output. Pure, so it can be tested
// without VS Code; notebookController.ts makes the vscode objects.
//
// The metadata is what VS Code's built-in ipynb serializer reads back when the notebook
// is saved (outputType, metadata, executionCount, transient, originalError), so a saved
// notebook has the same outputs as Jupyter would write.

export interface JupyterOutput {
    output_type: string;
    name?: string;
    text?: string | string[];
    data?: Record<string, unknown>;
    metadata?: Record<string, unknown>;
    execution_count?: number | null;
    ename?: string;
    evalue?: string;
    traceback?: string[];
    display_id?: string | null;
    wait?: boolean;
}

export interface OutputItem {
    mime: string;
    data: Uint8Array;
}

export interface CellOutput {
    items: OutputItem[];
    metadata: Record<string, unknown>;
}

export const STDOUT = 'application/vnd.code.notebook.stdout';
export const STDERR = 'application/vnd.code.notebook.stderr';
export const ERROR = 'application/vnd.code.notebook.error';

const BINARY = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/bmp', 'image/webp']);
const encoder = new TextEncoder();

function joined(value: unknown): string {
    return Array.isArray(value) ? value.join('') : String(value ?? '');
}

/** Whether a mime type's value is JSON (application/json, *+json) rather than text. */
function isJsonMime(mime: string): boolean {
    return mime === 'application/json' || mime.endsWith('+json');
}

/** One mime bundle entry as bytes: images from base64, JSON as JSON, text as text. */
export function itemOf(mime: string, value: unknown): OutputItem {
    if (BINARY.has(mime) && typeof value === 'string') {
        return { mime, data: Uint8Array.from(Buffer.from(value.replace(/\s/g, ''), 'base64')) };
    }
    if (isJsonMime(mime) || (typeof value !== 'string' && !Array.isArray(value))) {
        return { mime, data: encoder.encode(JSON.stringify(value)) };
    }
    return { mime, data: encoder.encode(joined(value)) };
}

/** A stream's text as an output item (stdout or stderr). */
export function streamItem(name: string | undefined, text: string): OutputItem {
    return { mime: name === 'stderr' ? STDERR : STDOUT, data: encoder.encode(text) };
}

/**
 * A Jupyter output as a cell output, or undefined for one that isn't shown
 * (clear_output and update_display_data are handled by the caller).
 */
export function cellOutput(output: JupyterOutput): CellOutput | undefined {
    const transient = output.display_id ? { display_id: output.display_id } : undefined;
    switch (output.output_type) {
        case 'stream':
            return {
                items: [streamItem(output.name, joined(output.text))],
                metadata: { outputType: 'stream' },
            };
        case 'display_data':
        case 'execute_result': {
            const data = output.data ?? {};
            const metadata: Record<string, unknown> = { outputType: output.output_type, metadata: output.metadata ?? {} };
            if (output.output_type === 'execute_result') {
                metadata.executionCount = output.execution_count ?? null;
            }
            if (transient) {
                metadata.transient = transient;
            }
            return { items: Object.entries(data).map(([mime, value]) => itemOf(mime, value)), metadata };
        }
        case 'error': {
            const traceback = output.traceback ?? [];
            const error = {
                name: output.ename ?? 'Error',
                message: output.evalue ?? '',
                stack: traceback.join('\n'),
            };
            return {
                items: [{ mime: ERROR, data: encoder.encode(JSON.stringify(error)) }],
                metadata: { outputType: 'error', originalError: { ename: error.name, evalue: error.message, traceback } },
            };
        }
        default:
            return undefined;
    }
}
