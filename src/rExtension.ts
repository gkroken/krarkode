// Living alongside the R extension (REditorSupport.r, "vscode-R").
//
// Both bind Ctrl+Enter (in R and R Markdown files), Ctrl+Shift+S, Alt+Enter,
// Ctrl+Shift+Enter, Ctrl+Alt+B and Ctrl+Alt+E in R files (Cmd for Ctrl on a Mac) under
// the same condition, and VS Code then runs whichever
// extension it loaded last: the same line can go to krarkode's Console in one window and
// to vscode-R's terminal in the next. An extension can't take a key from another, but
// the user's keybindings can: resources/vscode-r-keybindings.json lists the lines that
// leave those keys to krarkode (Atelier puts them in a new user's keybindings itself).
// Its language server (R's languageserver package) would also double Ark's
// completions, hovers and diagnostics.
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

export const R_EXTENSION_IDS = ['REditorSupport.r', 'Ikuyadeu.r'];
const SHOWN_KEY = 'krarkode.rExtensionNoticeShown';

/**
 * The keybindings that leave the shared keys to krarkode, as JSON lines to paste. On a
 * Mac vscode-R binds Cmd where it binds Ctrl elsewhere (Option+Enter is Alt+Enter), so
 * the lines name Cmd there. The file itself is the Linux and Windows list (Atelier copies
 * it as it is).
 */
export function keybindingsToPaste(extensionPath: string, platform: NodeJS.Platform = process.platform): string {
    const entries = JSON.parse(fs.readFileSync(path.join(extensionPath, 'resources', 'vscode-r-keybindings.json'), 'utf8')) as Array<{
        key: string;
        command: string;
    }>;
    return entries
        .map((e) => (platform === 'darwin' ? { ...e, key: e.key.replace(/\bctrl\b/g, 'cmd') } : e))
        .map((e) => `    ${JSON.stringify(e)},`)
        .join('\n');
}

/** Shows the notice once, if vscode-R is installed and the setting allows it. */
export async function noticeRExtension(context: vscode.ExtensionContext): Promise<void> {
    const installed = R_EXTENSION_IDS.some((id) => vscode.extensions.getExtension(id));
    if (!installed || context.globalState.get<boolean>(SHOWN_KEY)) {
        return;
    }
    if (!vscode.workspace.getConfiguration('krarkode').get<boolean>('warnAboutRExtension', true)) {
        return;
    }
    await context.globalState.update(SHOWN_KEY, true);
    const keys = 'Open Keyboard Shortcuts (JSON)';
    const lsp = "Turn Off vscode-R's Language Server";
    const mod = process.platform === 'darwin' ? 'Cmd' : 'Ctrl';
    const pick = await vscode.window.showInformationMessage(
        `The R extension (vscode-R) is installed too. Both bind ${mod}+Enter (in R and R Markdown files), ${mod}+Shift+S and other run keys in R files, ` +
            "so VS Code may send code to vscode-R's terminal instead of krarkode's Console. " +
            'Keyboard Shortcuts (JSON) opens with the lines that leave those keys to krarkode copied, ready to paste. ' +
            "Two language servers also double completions and diagnostics: Ark's knows your session.",
        keys,
        lsp,
    );
    if (pick === keys) {
        await vscode.env.clipboard.writeText(keybindingsToPaste(context.extensionPath));
        await vscode.commands.executeCommand('workbench.action.openGlobalKeybindingsFile');
        void vscode.window.showInformationMessage('Copied: paste the lines inside the [ ] of your keybindings.json.');
    } else if (pick === lsp) {
        await vscode.workspace.getConfiguration('r').update('lsp.enabled', false, vscode.ConfigurationTarget.Global);
    }
}
