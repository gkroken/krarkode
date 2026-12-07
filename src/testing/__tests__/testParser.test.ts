import { describe, expect, test } from 'vitest';
import { parseTests, ParsedTest } from '../testParser';

const shape = (tests: ParsedTest[]): unknown[] =>
    tests.map((t) => (t.children.length ? [t.kind, t.label, shape(t.children)] : [t.kind, t.label]));

describe('parseTests', () => {
    test('finds test_that() calls with their lines', () => {
        const src = 'test_that("adds", {\n  expect_equal(1 + 1, 2)\n})\n\ntest_that(\'other\', { })\n';
        const tests = parseTests(src);
        expect(shape(tests)).toEqual([
            ['test_that', 'adds'],
            ['test_that', 'other'],
        ]);
        expect(tests[0].span).toEqual({ startLine: 0, startCol: 0, endLine: 2, endCol: 2 });
        expect(tests[1].span.startLine).toBe(4);
    });

    test('nests it() and describe() in describe()', () => {
        const src = [
            'describe("mean", {',
            '  it("averages", { expect_equal(mean(1:3), 2) })',
            '  describe("empty", {',
            '    it("is NaN", { expect_true(is.nan(mean(numeric()))) })',
            '  })',
            '})',
        ].join('\n');
        expect(shape(parseTests(src))).toEqual([
            ['describe', 'mean', [['it', 'averages'], ['describe', 'empty', [['it', 'is NaN']]]]],
        ]);
    });

    test('ignores calls in comments and strings, and it() outside describe()', () => {
        const src = [
            '# test_that("commented", {})',
            'x <- "test_that(\\"in a string\\", {})"',
            'y <- r"(test_that("raw", {}))"',
            'it("loose", {})',
            'test_that("real", { z <- ")" })',
        ].join('\n');
        expect(shape(parseTests(src))).toEqual([['test_that', 'real']]);
    });

    test('skips tests named by an expression, and keeps going after them', () => {
        const src = 'test_that(paste0("a", "b"), { })\ntest_that("named", { })\n';
        expect(shape(parseTests(src))).toEqual([['test_that', 'named']]);
    });

    test('takes testthat:: calls and a desc = argument, not other packages\' it()', () => {
        const src = [
            'testthat::test_that(code = { }, desc = "by name")',
            'describe("d", { other::it("no", {}); it("yes", {}) })',
            'obj$test_that("method", {})',
        ].join('\n');
        const tests = parseTests(src);
        expect(shape(tests)).toEqual([
            ['test_that', 'by name'],
            ['describe', 'd', [['it', 'yes']]],
        ]);
        expect(tests[0].span.startCol).toBe(0);
    });

    test('unescapes labels', () => {
        const src = 'test_that("quotes \\"inside\\" and \\u00e9", { })\ntest_that(r"[it\'s (raw)]", { })\n';
        expect(parseTests(src).map((t) => t.label)).toEqual(['quotes "inside" and é', "it's (raw)"]);
    });

    test('a test being typed (no closing bracket yet) still shows', () => {
        const src = 'test_that("first", { })\ntest_that("typing", {\n  expect_true(\n';
        const tests = parseTests(src);
        expect(shape(tests)).toEqual([
            ['test_that', 'first'],
            ['test_that', 'typing'],
        ]);
        expect(tests[1].span.endLine).toBe(3);
    });
});
