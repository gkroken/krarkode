import { describe, expect, test, vi } from 'vitest';

vi.mock('vscode', () => ({}));
vi.mock('../../util', () => ({}));
vi.mock('../../python/pythonKernel', () => ({}));

import { languageOf, notebookLanguage } from '../notebookController';

describe('notebookLanguage', () => {
    test.each([
        [{ metadata: { kernelspec: { name: 'ir', language: 'R' } } }, 'r'],
        [{ kernelspec: { name: 'ark', language: 'R' } }, 'r'],
        [{ metadata: { language_info: { name: 'python', version: '3.12' } } }, 'python'],
        [{ metadata: { kernelspec: { name: 'python3' } } }, 'python'],
        [{ metadata: { kernelspec: { name: 'julia-1.10', language: 'julia' } } }, undefined],
        [{}, undefined],
        [undefined, undefined],
    ])('%j is %s', (metadata, expected) => {
        expect(notebookLanguage(metadata as Record<string, unknown> | undefined)).toBe(expected);
    });
});

describe('languageOf', () => {
    test('metadata first, then the first R or Python cell, then Python', () => {
        expect(languageOf({ metadata: { kernelspec: { language: 'R' } } }, ['python'])).toBe('r');
        expect(languageOf({}, ['markdown', 'r', 'python'])).toBe('r');
        expect(languageOf(undefined, ['sql'])).toBe('python');
    });
});
