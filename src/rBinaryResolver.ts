import * as crypto from 'crypto';
import * as fs from 'fs';
import { getRfromEnvPath, isExecutableFile, getConfiguredRBinaryPaths, resolvePixiManifestPath } from './util';
import { resolvePixiEnvironments } from './pixi/pixiResolver';
import { getLogger, LogCategory } from './logging/logger';
import { compareVersionsDesc, describeInstall, wellKnownRBinaries } from './rVersions';

/**
 * A candidate R binary from one of the supported sources.
 */
export interface RBinaryCandidate {
    label: string;
    rBinaryPath: string;
    source: 'setting' | 'pixi' | 'path' | 'system' | 'conda';
    detail?: string;
    /** "4.5.3", read from the R's Rversion.h. */
    version?: string;
    /** R_HOME, resolved: one candidate per R. */
    rHome?: string;
}

// --- Cache layer ---

interface RBinaryCache {
    candidates: RBinaryCandidate[];
    configSnapshot: string;
    timestamp: number;
}

let candidateCache: RBinaryCache | undefined;

const CACHE_TTL_MS = 60_000; // 1 minute safety-net TTL

function buildConfigSnapshot(): string {
    const pixiManifestPath = resolvePixiManifestPath();
    let pixiContentHash = '';
    if (pixiManifestPath) {
        try {
            const content = fs.readFileSync(pixiManifestPath, 'utf8');
            pixiContentHash = crypto.createHash('md5').update(content).digest('hex');
        } catch {
            // file missing or unreadable — hash stays empty
        }
    }
    return JSON.stringify({
        rBinaryPath: getConfiguredRBinaryPaths(),
        pixiManifestPath,
        pixiContentHash,
    });
}

/**
 * Invalidate the R binary candidate cache.
 * Call when relevant configuration changes (r.binaryPath, pixi.manifestPath).
 */
export function invalidateRBinaryCache(): void {
    if (candidateCache) {
        getLogger().debug('runtime', LogCategory.RBinary, 'Cache invalidated');
    }
    candidateCache = undefined;
}

/**
 * Collect R binary candidates from all configured sources:
 * 1. User setting (krarkode.r.binaryPath)
 * 2. Pixi environments (krarkode.pixi.manifestPath → pixi.toml)
 * 3. System PATH
 *
 * Results are deduplicated by rBinaryPath and cached within the extension
 * lifetime.  The cache is invalidated on config change or after TTL.
 */
export async function collectRBinaryCandidates(): Promise<RBinaryCandidate[]> {
    const log = getLogger();
    const currentSnapshot = buildConfigSnapshot();

    if (candidateCache) {
        const age = Date.now() - candidateCache.timestamp;
        const configMatch = candidateCache.configSnapshot === currentSnapshot;

        if (configMatch && age < CACHE_TTL_MS) {
            log.debug('runtime', LogCategory.RBinary,
                `Using cached candidates (${candidateCache.candidates.length} entries, age=${age}ms)`);
            return candidateCache.candidates;
        }

        log.debug('runtime', LogCategory.RBinary,
            `Cache stale: configMatch=${configMatch}, age=${age}ms`);
    }

    log.debug('runtime', LogCategory.RBinary, 'Running full R binary discovery');
    const candidates = await collectRBinaryCandidatesUncached();

    candidateCache = {
        candidates,
        configSnapshot: currentSnapshot,
        timestamp: Date.now(),
    };

    log.debug('runtime', LogCategory.RBinary,
        `Cached ${candidates.length} R binary candidates`);
    return candidates;
}

// --- Uncached discovery implementation ---

async function collectRBinaryCandidatesUncached(): Promise<RBinaryCandidate[]> {
    const log = getLogger();
    const candidates: RBinaryCandidate[] = [];
    const seen = new Set<string>();

    const addCandidate = (candidate: RBinaryCandidate) => {
        if (!seen.has(candidate.rBinaryPath)) {
            seen.add(candidate.rBinaryPath);
            candidates.push(candidate);
        }
    };

    // 1. User-configured R binary paths (string or array)
    const configuredPaths = getConfiguredRBinaryPaths();
    for (const userRPath of configuredPaths) {
        if (isExecutableFile(userRPath)) {
            log.debug('runtime', LogCategory.RBinary, `R candidate from setting: ${userRPath}`);
            addCandidate({
                label: 'User setting',
                rBinaryPath: userRPath,
                source: 'setting',
                detail: userRPath,
            });
        } else {
            log.debug('runtime', LogCategory.RBinary, `R setting path not executable: ${userRPath}`);
        }
    }

    // 2. Pixi environments
    const pixiManifestPath = resolvePixiManifestPath();
    if (pixiManifestPath) {
        log.debug('runtime', LogCategory.RBinary, `Resolving pixi environments from: ${pixiManifestPath}`);
        try {
            const pixiEnvs = resolvePixiEnvironments({
                manifestPath: pixiManifestPath,
                logger: (msg) => log.debug('runtime', LogCategory.RBinary, msg),
            });
            for (const env of pixiEnvs) {
                addCandidate({
                    label: `pixi: ${env.name}`,
                    rBinaryPath: env.rBinaryPath,
                    source: 'pixi',
                    detail: env.rBinaryPath,
                });
            }
        } catch (error) {
            log.debug('runtime', LogCategory.RBinary, `pixi resolution error: ${error}`);
        }
    }

    // 3. System PATH
    const pathR = getRfromEnvPath();
    if (pathR) {
        log.debug('runtime', LogCategory.RBinary, `R candidate from PATH: ${pathR}`);
        addCandidate({
            label: 'System PATH',
            rBinaryPath: pathR,
            source: 'path',
            detail: pathR,
        });
    }

    // 4. Other installs: /opt/R/<version> (rig; where Workbench admins put R versions),
    //    the distribution's and rocker's R, conda environments in the home folder.
    for (const p of wellKnownRBinaries()) {
        const conda = /\/(envs)\//.test(p);
        addCandidate({ label: conda ? 'conda' : 'Installed', rBinaryPath: p, source: conda ? 'conda' : 'system', detail: p });
    }

    // One candidate per R (PATH's R and /usr/local/lib/R/bin/R are the same R), each
    // with its version; the first source to name an R keeps it.
    const byHome = new Map<string, RBinaryCandidate>();
    const unknown: RBinaryCandidate[] = [];
    for (const c of candidates) {
        const install = describeInstall(c.rBinaryPath);
        if (!install) {
            unknown.push(c);
            continue;
        }
        if (byHome.has(install.rHome)) {
            continue;
        }
        const where = c.source === 'pixi' ? c.label : c.source === 'conda' ? `conda: ${c.rBinaryPath.split('/envs/')[1]?.split('/')[0] ?? ''}` : '';
        byHome.set(install.rHome, {
            ...c,
            version: install.version,
            rHome: install.rHome,
            label: `R ${install.version ?? '(version unknown)'}${where ? ` (${where})` : ''}`,
            detail: c.source === 'setting' ? `${c.rBinaryPath} (krarkode.r.binaryPath)` : c.rBinaryPath,
        });
    }
    const result = [...byHome.values(), ...unknown];
    // The setting and pixi first, as chosen; the rest newest first.
    const rank = (c: RBinaryCandidate) => (c.source === 'setting' ? 0 : c.source === 'pixi' ? 1 : 2);
    result.sort((a, b) => rank(a) - rank(b) || (rank(a) === 2 ? compareVersionsDesc(a.version ?? '0', b.version ?? '0') : 0));

    log.debug('runtime', LogCategory.RBinary, `Total R binary candidates: ${result.length}`);
    return result;
}
