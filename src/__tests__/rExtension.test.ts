import * as path from 'path';
import { describe, expect, test, vi } from 'vitest';

vi.mock('vscode', () => ({}));
import { keybindingsToPaste } from '../rExtension';

describe('living alongside vscode-R', () => {
    test('the lines to paste remove each of vscode-R\'s run and source keys, Ctrl and Mac Cmd, and nothing else', () => {
        const text = keybindingsToPaste(path.resolve(__dirname, '..', '..'));
        const entries = JSON.parse(`[${text.replace(/,\s*$/, '')}]`) as Array<{ key: string; command: string }>;
        expect(entries.map((e) => `${e.key} ${e.command}`)).toEqual([
            'ctrl+enter -r.runSelection',
            'ctrl+shift+s -r.runSource',
            'alt+enter -r.runSelectionRetainCursor',
            'ctrl+shift+enter -r.runSourcewithEcho',
            'ctrl+alt+b -r.runFromBeginningToLine',
            'ctrl+alt+e -r.runFromLineToEnd',
            'cmd+enter -r.runSelection',
            'cmd+shift+s -r.runSource',
            'cmd+shift+enter -r.runSourcewithEcho',
            'cmd+alt+b -r.runFromBeginningToLine',
            'cmd+alt+e -r.runFromLineToEnd',
        ]);
    });
});
