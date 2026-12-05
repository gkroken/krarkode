// Atelier (github.com/gkroken/Atelier) runs this extension in its VS Code image.
// When a session is suspended, Atelier saves each Ark session's R workspace as
// $ATELIER_USER_DATA_DIR/ark-workspaces/<session name>.RData, and its R profile
// restores it when a session of that name starts. Here: the name the first session
// gets, so that it picks up the workspace. Outside Atelier, the name is "R".

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

/** Workspaces saved by a suspend (before this container started), newest first. */
export function savedWorkspaces(env: NodeJS.ProcessEnv = process.env): string[] {
    const dataDir = env.ATELIER_USER_DATA_DIR;
    const started = Number(env.ATELIER_STARTED) * 1000;
    if (!dataDir || !(started > 0)) {
        return [];
    }
    const dir = path.join(dataDir, 'ark-workspaces');
    try {
        return fs
            .readdirSync(dir)
            .filter((f) => f.endsWith('.RData'))
            .map((f) => ({ name: f.slice(0, -'.RData'.length), mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
            .filter((w) => w.mtime < started && /^[A-Za-z0-9._-]+$/.test(w.name))
            .sort((a, b) => b.mtime - a.mtime)
            .map((w) => w.name);
    } catch {
        return [];
    }
}

/** The name for a session started because code ran with none. */
export function defaultSessionName(env: NodeJS.ProcessEnv = process.env): string {
    return savedWorkspaces(env)[0] ?? 'R';
}

/** If other sessions' workspaces were saved too, says how to get them back. */
export function mentionOtherSavedWorkspaces(env: NodeJS.ProcessEnv = process.env): void {
    const others = savedWorkspaces(env).slice(1);
    if (others.length > 0) {
        void vscode.window.showInformationMessage(
            `Also saved when this session was suspended: ${others.join(', ')}. To get one back, run "Krarkode: Create Ark Session With Name…" and give that name.`,
        );
    }
}
