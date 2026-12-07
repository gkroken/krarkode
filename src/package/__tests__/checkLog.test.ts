import { describe, expect, test } from 'vitest';
import { checkStatus, definitionLine, parseCheckLog } from '../checkLog';
import { isPackageName, parseDescription, withTestthat } from '../rPackage';

const LOG = `* using log directory ‘/tmp/x/shopcalc.Rcheck’
* using R version 4.5.3 (2026-03-11)
* checking for file ‘shopcalc/DESCRIPTION’ ... OK
* checking R code for possible problems ... NOTE
order_total: no visible binding for global variable ‘tax’
Undefined global variables or functions:
  tax
* checking Rd files ... WARNING
checkRd: (-1) order_mean.Rd:12: Lost braces
* checking for code/documentation mismatches ... OK
* checking examples ... ERROR
Running examples in ‘shopcalc-Ex.R’ failed
The error most likely occurred in:

> ### Name: order_mean
Error in order_mean(numeric()) : no orders
Execution halted
* checking tests ... [3s/4s] ERROR
  Running ‘testthat.R’ [2s/3s]
Running the tests in ‘tests/testthat.R’ failed.
── Failure (test-totals.R:8:3): order_mean is wrong on purpose ──
* DONE

Status: 2 ERRORs, 1 WARNING, 1 NOTE
`;

describe('parseCheckLog', () => {
    test('reads each NOTE, WARNING and ERROR with what it points at', () => {
        const problems = parseCheckLog(LOG);
        expect(problems.map((p) => [p.severity, p.check, p.file, p.line, p.func])).toEqual([
            ['note', 'checking R code for possible problems', undefined, undefined, 'order_total'],
            ['warning', 'checking Rd files', 'order_mean.Rd', 12, undefined],
            ['error', 'checking examples', undefined, undefined, undefined],
            ['error', 'checking tests', 'test-totals.R', 8, undefined],
        ]);
        expect(problems[0].details).toBe('order_total: no visible binding for global variable ‘tax’\nUndefined global variables or functions:\n  tax');
        expect(problems[2].details).toContain('Error in order_mean(numeric()) : no orders');
    });

    test('the status line', () => {
        expect(checkStatus(LOG)).toBe('2 ERRORs, 1 WARNING, 1 NOTE');
        expect(checkStatus('* DONE\n\nStatus: OK\n')).toBe('OK');
    });
});

describe('definitionLine', () => {
    test("finds a function's definition", () => {
        const text = '#\' Doc\norder_total <- function(x) {\n  x\n}\n`odd name` = function() 1\n';
        expect(definitionLine(text, 'order_total')).toBe(1);
        expect(definitionLine(text, 'odd name')).toBe(4);
        expect(definitionLine(text, 'missing')).toBeUndefined();
    });
});

describe('parseDescription', () => {
    test('fields, with continued lines joined', () => {
        const d = parseDescription('Package: shopcalc\nTitle: Totals\nSuggests:\n    testthat (>= 3.0.0),\n    knitr\nRoxygenNote: 7.3.3\n');
        expect(d).toEqual({ Package: 'shopcalc', Title: 'Totals', Suggests: ' testthat (>= 3.0.0), knitr', RoxygenNote: '7.3.3' });
    });
});

describe('withTestthat', () => {
    test('adds testthat to Suggests (one line or several) and the edition', () => {
        expect(withTestthat('Package: a\nSuggests: knitr\nLicense: MIT\n').text).toBe(
            'Package: a\nSuggests: knitr,\n    testthat (>= 3.0.0)\nLicense: MIT\nConfig/testthat/edition: 3\n',
        );
        expect(withTestthat('Package: a\nSuggests:\n    knitr,\n    rmarkdown\nLicense: MIT').text).toBe(
            'Package: a\nSuggests:\n    knitr,\n    rmarkdown,\n    testthat (>= 3.0.0)\nLicense: MIT\nConfig/testthat/edition: 3\n',
        );
        expect(withTestthat('Package: a\n').text).toBe('Package: a\nSuggests:\n    testthat (>= 3.0.0)\nConfig/testthat/edition: 3\n');
    });

    test('leaves a package that has it alone', () => {
        const d = 'Package: a\nSuggests: testthat (>= 3.0.0)\nConfig/testthat/edition: 3\n';
        expect(withTestthat(d)).toEqual({ text: d, changed: [] });
    });
});

test("package names follow R's rule (they go into R code)", () => {
    expect(['shopcalc', 'data.table', 'R6', 'x1'].every(isPackageName)).toBe(true);
    expect(['a', '1pkg', 'pkg.', 'my-pkg', 'x); system("id")', ''].some(isPackageName)).toBe(false);
});
