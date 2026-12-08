/**
 * The R installations on this machine, with their versions, and which one a new session
 * uses. Versions are read from each R's Rversion.h, without starting R.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface RInstall {
    /** The R front end (bin/R) sessions start. */
    rBinaryPath: string;
    /** R_HOME, resolved (two front ends of one R are one install). */
    rHome: string;
    /** "4.5.3", or undefined if it can't be read. */
    version?: string;
}

/** R_HOME of an R front end: from the script's R_HOME_DIR line, else bin/R's parent. */
export function rHomeOf(rBinary: string): string | undefined {
    let real: string;
    try {
        real = fs.realpathSync(rBinary);
    } catch {
        return undefined;
    }
    try {
        // R's bin/R is a shell script that sets R_HOME_DIR (it may be a pixi/conda wrapper).
        const head = fs.readFileSync(real, 'utf8').slice(0, 20000);
        const m = /^\s*R_HOME_DIR=["']?([^"'\s]+)["']?\s*$/m.exec(head);
        if (m && fs.existsSync(path.join(m[1], 'bin'))) {
            return fs.realpathSync(m[1]);
        }
    } catch {
        // a binary, not a script
    }
    // <R_HOME>/bin/R, or <prefix>/bin/R next to <prefix>/lib/R (conda, /opt/R/x.y.z).
    const binDir = path.dirname(real);
    for (const home of [path.dirname(binDir), path.join(path.dirname(binDir), 'lib', 'R'), path.join(path.dirname(binDir), 'lib64', 'R')]) {
        if (fs.existsSync(path.join(home, 'include', 'Rversion.h')) || fs.existsSync(path.join(home, 'etc', 'Renviron'))) {
            try {
                return fs.realpathSync(home);
            } catch {
                return home;
            }
        }
    }
    return undefined;
}

/** "4.5.3" from R_HOME's include/Rversion.h (R_MAJOR "4", R_MINOR "5.3"). */
export function rVersionAt(rHome: string): string | undefined {
    const headers = [path.join(rHome, 'include', 'Rversion.h')];
    if (rHome === '/usr/lib/R') {
        headers.push('/usr/share/R/include/Rversion.h'); // Debian's r-base keeps them there
    }
    for (const header of headers) {
        try {
            const text = fs.readFileSync(header, 'utf8');
            const major = /#define\s+R_MAJOR\s+"(\d+)"/.exec(text)?.[1];
            const minor = /#define\s+R_MINOR\s+"([\d.]+)"/.exec(text)?.[1];
            if (major && minor) {
                return `${major}.${minor}`;
            }
        } catch {
            // next
        }
    }
    return undefined;
}

export function describeInstall(rBinaryPath: string): RInstall | undefined {
    const rHome = rHomeOf(rBinaryPath);
    if (!rHome) {
        return undefined;
    }
    return { rBinaryPath, rHome, version: rVersionAt(rHome) };
}

/**
 * Where R is installed besides PATH and the settings: /opt/R/<version> (rig, and where
 * Posit Workbench admins put R versions), the distribution's and rocker's R, and conda
 * environments in the home folder.
 */
export function wellKnownRBinaries(home = os.homedir()): string[] {
    const found: string[] = [];
    const add = (p: string) => {
        if (isExecutable(p)) {
            found.push(p);
        }
    };
    for (const v of listDir('/opt/R').sort(compareVersionsDesc)) {
        add(path.join('/opt/R', v, 'bin', 'R'));
    }
    add('/usr/local/bin/R');
    add('/usr/bin/R');
    add('/usr/local/lib/R/bin/R');
    add('/usr/lib/R/bin/R');
    for (const base of ['.conda/envs', 'miniforge3/envs', 'mambaforge/envs', 'miniconda3/envs', 'anaconda3/envs', 'micromamba/envs', '.local/share/mamba/envs']) {
        for (const env of listDir(path.join(home, base))) {
            add(path.join(home, base, env, 'bin', 'R'));
        }
    }
    return found;
}

/** The installs among these paths, one per R_HOME (the first path to it wins). */
export function distinctInstalls(paths: string[]): RInstall[] {
    const byHome = new Map<string, RInstall>();
    for (const p of paths) {
        const install = describeInstall(p);
        if (install && !byHome.has(install.rHome)) {
            byHome.set(install.rHome, install);
        }
    }
    return [...byHome.values()];
}

/** The R version a project's renv.lock records ("R": {"Version": ...}). */
export function renvRVersion(projectDir: string): string | undefined {
    try {
        const lock = JSON.parse(fs.readFileSync(path.join(projectDir, 'renv.lock'), 'utf8')) as { R?: { Version?: unknown } };
        const v = lock.R?.Version;
        return typeof v === 'string' && /^\d+\.\d+(\.\d+)?$/.test(v) ? v : undefined;
    } catch {
        return undefined;
    }
}

/**
 * The R a new session uses, without asking: the one chosen for this project (if it is
 * still installed), else the one the project's renv.lock records (if installed), else
 * the first (the setting, pixi, then PATH, in the resolver's order).
 */
export function preferredInstall(
    installs: RInstall[],
    chosen: string | undefined,
    renvVersion: string | undefined,
): { install: RInstall; why: 'chosen' | 'renv' | 'default' } | undefined {
    if (installs.length === 0) {
        return undefined;
    }
    if (chosen) {
        const hit = installs.find((i) => i.rBinaryPath === chosen) ?? installs.find((i) => i.rHome === chosen);
        if (hit) {
            return { install: hit, why: 'chosen' };
        }
    }
    if (renvVersion) {
        const hit = installs.find((i) => i.version === renvVersion);
        if (hit) {
            return { install: hit, why: 'renv' };
        }
    }
    return { install: installs[0], why: 'default' };
}

/**
 * The order R candidates are offered, and the first is the default: the setting, pixi,
 * PATH (as given), then the other installs (/opt/R, conda, ...) newest first. PATH's R
 * comes before the others: on a server it is the default the admins set
 * (krarkode-f2ac7a8-F1).
 */
export function orderCandidates<T extends { source: string; version?: string }>(candidates: T[]): T[] {
    const rank = (c: T) => ({ setting: 0, pixi: 1, path: 2 } as Record<string, number>)[c.source] ?? 3;
    return candidates
        .map((c, i) => ({ c, i }))
        .sort((a, b) => rank(a.c) - rank(b.c) || (rank(a.c) === 3 ? compareVersionsDesc(a.c.version ?? '0', b.c.version ?? '0') : 0) || a.i - b.i)
        .map((x) => x.c);
}

export function compareVersionsDesc(a: string, b: string): number {
    const pa = a.split(/[.-]/).map((x) => Number(x));
    const pb = b.split(/[.-]/).map((x) => Number(x));
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const d = (pb[i] ?? -1) - (pa[i] ?? -1);
        if (d !== 0 && !Number.isNaN(d)) {
            return d;
        }
    }
    return b.localeCompare(a);
}

function listDir(dir: string): string[] {
    try {
        return fs.readdirSync(dir);
    } catch {
        return [];
    }
}

function isExecutable(p: string): boolean {
    try {
        fs.accessSync(p, fs.constants.X_OK);
        return fs.statSync(p).isFile();
    } catch {
        return false;
    }
}

/**
 * Where each project's chosen R is kept: in the user's home, one entry per project
 * folder. Not VS Code's workspace or global storage: code-server keeps those under the
 * session's data folder, and gives a reloaded window a new workspace folder, so a
 * choice kept there is lost on a reload or a new session.
 */
export function chosenRStore(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
    const base = env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : path.join(home, '.local', 'share');
    return path.join(base, 'krarkode', 'r-versions.json');
}

function readStore(file: string): Record<string, string> {
    try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            return {};
        }
        return Object.fromEntries(Object.entries(data).filter((e): e is [string, string] => typeof e[1] === 'string'));
    } catch {
        return {};
    }
}

/** The R chosen for `folder` ('' when no folder is open), if any. */
export function readChosenR(file: string, folder: string): string | undefined {
    return readStore(file)[folder];
}

/** Keeps `rBinaryPath` as `folder`'s R, leaving other projects' entries as they are. */
export function writeChosenR(file: string, folder: string, rBinaryPath: string): void {
    const data = readStore(file);
    data[folder] = rBinaryPath;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 1));
    fs.renameSync(tmp, file);
}
