import { describe, expect, test } from 'vitest';
import { defaultPairSettings, deletePair, typePair, type PairSettings } from '../pairs';

// The input as text with | for the cursor (or [ ] around a selection, for wrap cases).
function at(text: string): [string, number, number] {
    const i = text.indexOf('|');
    return [text.slice(0, i) + text.slice(i + 1), i, i];
}
function shown(edit: { code: string; start: number; end: number } | undefined): string | undefined {
    if (!edit) {
        return undefined;
    }
    return edit.start === edit.end
        ? edit.code.slice(0, edit.start) + '|' + edit.code.slice(edit.start)
        : edit.code.slice(0, edit.start) + '[' + edit.code.slice(edit.start, edit.end) + ']' + edit.code.slice(edit.end);
}
function type(text: string, key: string, language = 'r', settings?: PairSettings): string | undefined {
    const [code, s, e] = at(text);
    return shown(typePair(code, s, e, key, language, settings));
}

describe('Console auto-closing pairs', () => {
    test('an opening bracket adds its closing one', () => {
        expect(type('mean|', '(')).toBe('mean(|)');
        expect(type('x|', '[')).toBe('x[|]');
        expect(type('function() |', '{')).toBe('function() {|}');
        expect(type('f(|)', '(')).toBe('f((|))');
    });

    test('not before a word: typing in front of text types just the bracket', () => {
        expect(type('|x', '(')).toBeUndefined();
        expect(type('|x', '"')).toBeUndefined();
    });

    test('a closing one that is already there is stepped over', () => {
        expect(type('mean(x|)', ')')).toBe('mean(x)|');
        expect(type('x[1|]', ']')).toBe('x[1]|');
        expect(type('"abc|"', '"')).toBe('"abc"|');
        expect(type('mean(x|', ')')).toBeUndefined();
    });

    test('quotes pair, but not after a letter, inside a string or in a comment', () => {
        expect(type('paste(|)', '"')).toBe('paste("|")');
        expect(type("x <- |", "'")).toBe("x <- '|'");
        expect(type('x <- |', '`')).toBe('x <- `|`');
        expect(type('don|', "'")).toBeUndefined();
        expect(type('"it is |', "'")).toBeUndefined();
        expect(type('x # say |', '"')).toBeUndefined();
        expect(type('"a # b" |', '"')).toBe('"a # b" "|"');
    });

    test('a backtick is no quote in Python', () => {
        expect(type('x = |', '`', 'python')).toBeUndefined();
        expect(type('print(|)', "'", 'python')).toBe("print('|')");
    });

    test('a bracket or quote typed over a selection wraps it', () => {
        expect(shown(typePair('x + y', 0, 5, '(', 'r'))).toBe('([x + y])');
        expect(shown(typePair('abc', 0, 3, '"', 'r'))).toBe('"[abc]"');
        expect(typePair('abc', 0, 3, 'z', 'r')).toBeUndefined();
    });

    test('Backspace between an empty pair removes both', () => {
        expect(shown(deletePair(...at('mean(|)'), 'r'))).toBe('mean|');
        expect(shown(deletePair(...at('"|"'), 'r'))).toBe('|');
        expect(deletePair(...at('mean(x|)'), 'r')).toBeUndefined();
        expect(deletePair(...at('|'), 'r')).toBeUndefined();
    });

    test("VS Code's settings turn it off or narrow it", () => {
        const never: PairSettings = { ...defaultPairSettings, brackets: 'never', quotes: 'never', surround: 'never', deletePair: 'never' };
        expect(type('mean|', '(', 'r', never)).toBeUndefined();
        expect(type('paste(|)', '"', 'r', never)).toBeUndefined();
        expect(type('mean(x|)', ')', 'r', never)).toBeUndefined();
        expect(typePair('abc', 0, 3, '(', 'r', never)).toBeUndefined();
        expect(deletePair(...at('mean(|)'), 'r', never)).toBeUndefined();
        const ws: PairSettings = { ...defaultPairSettings, brackets: 'beforeWhitespace' };
        expect(type('f(|)', '(', 'r', ws)).toBeUndefined();
        expect(type('f |', '(', 'r', ws)).toBe('f (|)');
    });
});
