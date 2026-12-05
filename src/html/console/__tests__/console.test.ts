import { describe, expect, test } from 'vitest';
import { applyCarriageReturns, parseAnsi, styleCss } from '../ansi';
import { isIncomplete, tokenize } from '../highlight';

describe('parseAnsi', () => {
    test('colours, bold and reset', () => {
        const { segments } = parseAnsi('a\x1b[1;31mred\x1b[0m b');
        expect(segments).toEqual([
            { text: 'a', style: {} },
            { text: 'red', style: { bold: true, fg: 1 } },
            { text: ' b', style: {} },
        ]);
        expect(styleCss(segments[1].style)).toBe('color: var(--vscode-terminal-ansiRed); font-weight: bold');
    });

    test('256 and true colour, bright colours', () => {
        expect(parseAnsi('\x1b[38;5;196mx').segments[0].style.fg).toBe('rgb(255, 0, 0)');
        expect(parseAnsi('\x1b[48;2;1;2;3mx').segments[0].style.bg).toBe('rgb(1, 2, 3)');
        expect(parseAnsi('\x1b[94mx').segments[0].style.fg).toBe(12);
    });

    test('other escapes are dropped', () => {
        expect(parseAnsi('\x1b[2Kab\x1b]0;title\x07c').segments).toEqual([{ text: 'abc', style: {} }]);
    });

    test('carriage returns overwrite the line, as on a terminal', () => {
        expect(applyCarriageReturns('10%\r50%\r100%\ndone\r\n')).toBe('100%\ndone\n');
        expect(applyCarriageReturns('abcdef\rXY')).toBe('XYcdef');
    });
});

describe('tokenize', () => {
    const kinds = (code: string) => tokenize(code).filter((t) => t.kind !== 'text').map((t) => [t.kind, t.text]);

    test('an assignment with a call, a string and a number', () => {
        expect(kinds('x <- paste("a", 1.5e3)')).toEqual([
            ['operator', '<-'],
            ['function', 'paste'],
            ['string', '"a"'],
            ['number', '1.5e3'],
        ]);
    });

    test('keywords, constants, comments, pipes and %in%', () => {
        expect(kinds('if (TRUE) x |> f() # note')).toEqual([
            ['keyword', 'if'],
            ['constant', 'TRUE'],
            ['operator', '|>'],
            ['function', 'f'],
            ['comment', '# note'],
        ]);
        expect(kinds('a %in% b')).toEqual([['operator', '%in%']]);
    });

    test('raw strings, unfinished strings and backticks', () => {
        expect(kinds('r"(a "quoted" b)"')).toEqual([['string', 'r"(a "quoted" b)"']]);
        expect(kinds('"open')).toEqual([['string', '"open']]);
        expect(kinds('`my var` <- 1')).toEqual([
            ['operator', '<-'],
            ['number', '1'],
        ]);
    });

    test('tokens cover the code exactly', () => {
        const code = 'f <- function(x, ...) {\n  x[["a"]] %>% g(.5L) ; y@z$w\n}';
        expect(tokenize(code).map((t) => t.text).join('')).toBe(code);
    });
});

describe('isIncomplete', () => {
    test.each([
        ['f <- function(a) {', true],
        ['c(1,', true],
        ['x <-', true],
        ['x |>', true],
        ['"open', true],
        ["'it\\'s", true],
        ['r"(raw', true],
        ['if (a) b else', true],
        ['1 + 1', false],
        ['f <- function(a) {\n  a + 1\n}', false],
        ['x <- "a)" # (', false],
        ['?mean', false],
        ['r"(a)"', false],
        ['x)', false],
    ])('%j → %s', (code, incomplete) => {
        expect(isIncomplete(code)).toBe(incomplete);
    });
});
