import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { expect, test } from 'vitest';
import { findTestFiles } from '../testController';

test('finds test files of a package at the root and in subfolders, not in libraries', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'krk-find-'));
    const touch = (p: string) => {
        fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
        fs.writeFileSync(path.join(root, p), '');
    };
    touch('tests/testthat/test-a.R');
    touch('tests/testthat/helper-x.R');
    touch('tests/testthat/test_b.r');
    touch('pkgs/other/tests/testthat/test-c.R');
    touch('renv/library/dep/tests/testthat/test-no.R');
    touch('.cache/x/tests/testthat/test-no.R');
    touch('mypkg.Rcheck/mypkg/tests/testthat/test-no.R');
    const found = (await findTestFiles(root)).map((f) => path.relative(root, f));
    expect(found).toEqual(['pkgs/other/tests/testthat/test-c.R', 'tests/testthat/test-a.R', 'tests/testthat/test_b.r']);
    fs.rmSync(root, { recursive: true, force: true });
});
