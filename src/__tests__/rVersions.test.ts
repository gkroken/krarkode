import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, describe, expect, test } from 'vitest';
import { chosenRStore, compareVersionsDesc, distinctInstalls, orderCandidates, preferredInstall, readChosenR, renvRVersion, rHomeOf, RInstall, rVersionAt, writeChosenR } from '../rVersions';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'krk-rv-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

/** A fake R: <prefix>/lib/R with Rversion.h, and a bin/R script naming R_HOME_DIR. */
function fakeR(prefix: string, version: string, script = true): string {
    const home = path.join(root, prefix, 'lib', 'R');
    const [major, ...rest] = version.split('.');
    fs.mkdirSync(path.join(home, 'include'), { recursive: true });
    fs.mkdirSync(path.join(home, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(home, 'include', 'Rversion.h'), `#define R_MAJOR  "${major}"\n#define R_MINOR  "${rest.join('.')}"\n`);
    const bin = path.join(root, prefix, 'bin', 'R');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, script ? `#!/bin/bash\n# Shell wrapper for R executable.\n\nR_HOME_DIR=${home}\nexport R_HOME_DIR\n` : '\x7fELF');
    fs.chmodSync(bin, 0o755);
    return bin;
}

describe('R installs', () => {
    test("reads R_HOME from bin/R's script, and the version from Rversion.h", () => {
        const bin = fakeR('opt/R/4.4.2', '4.4.2');
        const home = rHomeOf(bin)!;
        expect(home).toBe(fs.realpathSync(path.join(root, 'opt/R/4.4.2/lib/R')));
        expect(rVersionAt(home)).toBe('4.4.2');
    });

    test('without a script (conda), R_HOME is lib/R beside bin', () => {
        const bin = fakeR('conda/envs/r43', '4.3.1', false);
        expect(rVersionAt(rHomeOf(bin)!)).toBe('4.3.1');
    });

    test('two front ends of one R are one install; the first path wins', () => {
        const bin = fakeR('usr/local', '4.5.3');
        const link = path.join(root, 'usr/bin-R');
        fs.symlinkSync(bin, link);
        const installs = distinctInstalls([link, bin, '/nonexistent/R']);
        expect(installs).toHaveLength(1);
        expect(installs[0]).toMatchObject({ rBinaryPath: link, version: '4.5.3' });
    });

    test('versions sort newest first', () => {
        expect(['4.3.3', '4.10.0', '4.4.2'].sort(compareVersionsDesc)).toEqual(['4.10.0', '4.4.2', '4.3.3']);
    });
});

test("PATH's R comes before newer Rs elsewhere; the setting and pixi before it (krarkode-f2ac7a8-F1)", () => {
    const order = orderCandidates([
        { source: 'conda', version: '4.5.4' },
        { source: 'system', version: '4.3.3' },
        { source: 'path', version: '4.5.3' },
        { source: 'system', version: '4.4.3' },
        { source: 'pixi', version: '4.2.0' },
        { source: 'setting', version: '4.1.0' },
    ]);
    expect(order.map((c) => `${c.source} ${c.version}`)).toEqual([
        'setting 4.1.0', 'pixi 4.2.0', 'path 4.5.3', 'conda 4.5.4', 'system 4.4.3', 'system 4.3.3',
    ]);
});

describe('preferredInstall', () => {
    const a: RInstall = { rBinaryPath: '/usr/local/bin/R', rHome: '/usr/local/lib/R', version: '4.5.3' };
    const b: RInstall = { rBinaryPath: '/opt/R/4.4.2/bin/R', rHome: '/opt/R/4.4.2/lib/R', version: '4.4.2' };

    test("the project's choice, then renv.lock's version, then the first", () => {
        expect(preferredInstall([a, b], '/opt/R/4.4.2/bin/R', '4.5.3')).toEqual({ install: b, why: 'chosen' });
        expect(preferredInstall([a, b], undefined, '4.4.2')).toEqual({ install: b, why: 'renv' });
        expect(preferredInstall([a, b], undefined, undefined)).toEqual({ install: a, why: 'default' });
    });

    test('a choice or renv version no longer installed falls through', () => {
        expect(preferredInstall([a, b], '/opt/R/4.2.0/bin/R', '4.1.0')).toEqual({ install: a, why: 'default' });
        expect(preferredInstall([], undefined, undefined)).toBeUndefined();
    });
});

test("renvRVersion reads renv.lock's R version", () => {
    const dir = path.join(root, 'proj');
    fs.mkdirSync(dir);
    expect(renvRVersion(dir)).toBeUndefined();
    fs.writeFileSync(path.join(dir, 'renv.lock'), JSON.stringify({ R: { Version: '4.4.2', Repositories: [] }, Packages: {} }));
    expect(renvRVersion(dir)).toBe('4.4.2');
    fs.writeFileSync(path.join(dir, 'renv.lock'), '{ not json');
    expect(renvRVersion(dir)).toBeUndefined();
});

describe('the chosen R, per project', () => {
    test('is kept in the home, under XDG_DATA_HOME when it is set', () => {
        expect(chosenRStore({}, '/home/u')).toBe('/home/u/.local/share/krarkode/r-versions.json');
        expect(chosenRStore({ XDG_DATA_HOME: '/data/u' }, '/home/u')).toBe('/data/u/krarkode/r-versions.json');
        expect(chosenRStore({ XDG_DATA_HOME: 'relative' }, '/home/u')).toBe('/home/u/.local/share/krarkode/r-versions.json');
    });

    test('one entry per project, the others kept', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krarkode-chosen-'));
        const file = path.join(dir, 'krarkode', 'r-versions.json');
        expect(readChosenR(file, '/home/u/a')).toBeUndefined();
        writeChosenR(file, '/home/u/a', '/opt/R/4.4.3/bin/R');
        writeChosenR(file, '/home/u/b', '/usr/bin/R');
        writeChosenR(file, '/home/u/a', '/opt/R/4.3.1/bin/R');
        expect(readChosenR(file, '/home/u/a')).toBe('/opt/R/4.3.1/bin/R');
        expect(readChosenR(file, '/home/u/b')).toBe('/usr/bin/R');
        expect(readChosenR(file, '')).toBeUndefined();
        fs.writeFileSync(file, 'not json');
        expect(readChosenR(file, '/home/u/a')).toBeUndefined();
        fs.rmSync(dir, { recursive: true, force: true });
    });
});
