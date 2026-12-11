import * as path from 'path';
import { describe, expect, test, vi } from 'vitest';

vi.mock('vscode', () => ({}));
import { keybindingsToPaste } from '../rExtension';

describe('living alongside vscode-R', () => {
    test('the lines to paste remove each of vscode-R\'s run and source keys, and nothing else', () => {
        const text = keybindingsToPaste(path.resolve(__dirname, '..', '..'), 'linux');
        const entries = JSON.parse(`[${text.replace(/,\s*$/, '')}]`) as Array<{ key: string; command: string }>;
        expect(entries.map((e) => `${e.key} ${e.command}`)).toEqual([
            'ctrl+enter -r.runSelection',
            'ctrl+shift+s -r.runSource',
            'alt+enter -r.runSelectionRetainCursor',
            'ctrl+shift+enter -r.runSourcewithEcho',
            'ctrl+alt+b -r.runFromBeginningToLine',
            'ctrl+alt+e -r.runFromLineToEnd',
        ]);
    });

    test('on a Mac the lines name Cmd, as vscode-R binds there', () => {
        const text = keybindingsToPaste(path.resolve(__dirname, '..', '..'), 'darwin');
        const entries = JSON.parse(`[${text.replace(/,\s*$/, '')}]`) as Array<{ key: string; command: string }>;
        expect(entries.map((e) => e.key)).toEqual(['cmd+enter', 'cmd+shift+s', 'alt+enter', 'cmd+shift+enter', 'cmd+alt+b', 'cmd+alt+e']);
    });
});
