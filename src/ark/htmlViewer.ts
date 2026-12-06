import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import * as util from '../util';
import type { ShowHtmlFileParams } from './sidecarManager';
import { getLogger, LogCategory } from '../logging/logger';
import { panelSurface, SideBarSlot, WebviewSurface } from './webviewSurface';

const EMPTY_VIEWER = `<!DOCTYPE html><html><body style="color: var(--vscode-descriptionForeground); font-family: var(--vscode-font-family); padding: 1em;">HTML output from R (htmlwidgets, reports) shows here.</body></html>`;

/** http(s) on this machine: what code-server's port proxy can forward. */
export function isLocalHttpUrl(uri: { scheme: string; authority: string }): boolean {
    if (uri.scheme !== 'http' && uri.scheme !== 'https') {
        return false;
    }
    const host = uri.authority.replace(/^[^@]*@/, '').replace(/:\d+$/, '').toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '0.0.0.0';
}

function escapeHtml(value: string): string {
    return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/**
 * A web app in the Viewer: an address bar (the app's own URL), reload, and open in
 * the browser (a link: VS Code opens a webview's links in the browser), over a frame.
 */
export function urlViewerHtml(src: string, shown: string): string {
    const origin = new URL(src).origin;
    const nonce = Array.from({ length: 24 }, () => Math.floor(Math.random() * 36).toString(36)).join('');
    const csp = `default-src 'none'; frame-src ${origin}; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';`;
    return `<!DOCTYPE html>
<html><head>
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>
  html, body { margin: 0; padding: 0; height: 100%; overflow: hidden; }
  body { display: flex; flex-direction: column; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); }
  .bar { display: flex; align-items: center; gap: 4px; padding: 2px 6px; background: var(--vscode-sideBar-background, var(--vscode-editor-background)); }
  .url { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--vscode-descriptionForeground); }
  .bar button, .bar a { border: none; background: transparent; color: var(--vscode-icon-foreground); cursor: pointer; padding: 2px 6px; border-radius: 4px; text-decoration: none; font: inherit; }
  .bar button:hover, .bar a:hover { background: var(--vscode-toolbar-hoverBackground); }
  iframe { flex: 1; border: none; background: white; width: 100%; }
</style></head>
<body>
  <div class="bar">
    <span class="url" title="${escapeHtml(shown)}">${escapeHtml(shown)}</span>
    <button id="reload" title="Reload" aria-label="Reload">&#x21bb;</button>
    <a href="${escapeHtml(src)}" title="Open in the browser" aria-label="Open in the browser">&#x2197;</a>
  </div>
  <iframe id="app" src="${escapeHtml(src)}" title="${escapeHtml(shown)}"></iframe>
  <script nonce="${nonce}">
    document.getElementById('reload').addEventListener('click', () => {
      const frame = document.getElementById('app');
      frame.src = frame.src;
    });
  </script>
</body></html>`;
}

/**
 * HtmlViewer handles ShowHtmlFile events from Ark.
 * It displays HTML files in webview panels based on the destination parameter.
 */
export class HtmlViewer implements vscode.Disposable {
    private readonly panels = new Map<string, vscode.WebviewPanel>();
    private readonly outputChannel = getLogger().createChannel('ui', LogCategory.Html);
    /** The side bar's Viewer view (krarkode.html.viewColumn = SideBar, the default). */
    private sideBar: SideBarSlot | undefined;
    private viewSurface: WebviewSurface | undefined;
    /** The HTML file the side bar's Viewer shows last, for "Open in Editor". */
    private lastInSideBar: { filePath: string; title: string; height: number } | undefined;
    /** What to show once VS Code has created the Viewer view. */
    private pending: ((surface: WebviewSurface) => Promise<void>) | undefined;

    public createSideBarSlot(viewId: string): SideBarSlot {
        this.sideBar = new SideBarSlot(
            viewId,
            { enableScripts: true, localResourceRoots: [vscode.Uri.file('/')] },
            (surface) => {
                this.viewSurface = surface;
                surface.onDidDispose(() => {
                    if (this.viewSurface === surface) {
                        this.viewSurface = undefined;
                    }
                });
                const pending = this.pending;
                this.pending = undefined;
                if (pending) {
                    void pending(surface);
                } else {
                    surface.webview.html = EMPTY_VIEWER;
                }
            },
        );
        return this.sideBar;
    }

    private useSideBar(): boolean {
        return this.sideBar !== undefined && util.config().get<string>('krarkode.html.viewColumn') === 'SideBar';
    }

    private async showInSideBar(filePath: string, title: string, height: number): Promise<void> {
        this.lastInSideBar = { filePath, title, height };
        await this.showInViewerSurface((surface) => this.loadHtmlIntoPanel(surface, filePath, title, height));
    }

    /** Loads into the side bar's Viewer view, once VS Code has created it, and shows it. */
    private async showInViewerSurface(load: (surface: WebviewSurface) => Promise<void>): Promise<void> {
        if (this.viewSurface) {
            await load(this.viewSurface);
        } else {
            this.pending = load;
        }
        await this.sideBar!.open();
    }

    /**
     * Ark's show_url: a Shiny app or another web server R started. A local one shows
     * in an editor tab beside the code (through code-server's port proxy, so it works
     * in a browser on another machine); anything else opens in the browser. Not in the
     * side bar's Viewer, even when that is where HTML goes: an app needs room, and VS
     * Code can't resize a side bar view, so it got a sliver below Variables and Plots.
     * One tab for apps, reused, like RStudio's "Run in Window" (its Run App default).
     */
    public async showUrl(url: string): Promise<void> {
        let uri: vscode.Uri;
        try {
            uri = vscode.Uri.parse(url, true);
        } catch {
            getLogger().log('ui', LogCategory.Html, 'warn', `Not a URL: ${url}`);
            return;
        }
        if (!isLocalHttpUrl(uri)) {
            await vscode.env.openExternal(uri);
            return;
        }
        const external = (await vscode.env.asExternalUri(uri)).toString(true);
        const title = `localhost:${uri.authority.split(':')[1] ?? '80'}`;
        const load = async (surface: WebviewSurface) => {
            surface.webview.html = urlViewerHtml(external, url);
            surface.setTitle(title);
        };
        const column = this.useSideBar() ? vscode.ViewColumn.Beside : this.getViewColumn();
        const panel = this.getOrCreatePanel('app', 'App', column);
        await load(panelSurface(panel));
        panel.reveal(undefined, true);
    }

    /**
     * The Viewer's "Open in Editor" button: what the side bar's Viewer shows, again in
     * an editor tab beside the code, where it has room (the side bar's Viewer can't be
     * resized by an extension, and sits below Variables and Plots). Like RStudio's
     * "Show in new window".
     */
    public async openViewerInEditor(): Promise<void> {
        const last = this.lastInSideBar;
        if (!last || !fs.existsSync(last.filePath)) {
            void vscode.window.showInformationMessage('The Viewer has nothing to open yet.');
            return;
        }
        const panel = this.getOrCreatePanel('viewer', last.title || 'HTML Viewer', vscode.ViewColumn.Beside);
        await this.loadHtmlIntoPanel(panelSurface(panel), last.filePath, last.title, last.height);
        panel.reveal(undefined, true);
    }

    public async showHtmlFile(params: ShowHtmlFileParams): Promise<void> {
        const { path: filePath, title, destination, height } = params;

        // Validate file exists
        if (!fs.existsSync(filePath)) {
            getLogger().log('ui', LogCategory.Html, 'error', `HTML file not found: ${filePath}`);
            void vscode.window.showErrorMessage(`HTML file not found: ${filePath}`);
            return;
        }

        switch (destination) {
            case 'viewer':
                await this.showInViewer(filePath, title, height);
                break;
            case 'plot':
                await this.showInPlotPane(filePath, title, height);
                break;
            case 'editor':
                await this.openInEditor(filePath);
                break;
            default:
                getLogger().log(
                    'ui',
                    LogCategory.Html,
                    'warn',
                    `Unknown destination: ${destination}, defaulting to viewer`,
                );
                await this.showInViewer(filePath, title, height);
        }
    }

    private async showInViewer(filePath: string, title: string, height: number): Promise<void> {
        if (this.useSideBar()) {
            await this.showInSideBar(filePath, title, height);
            return;
        }
        const viewColumn = this.getViewColumn();
        const panel = this.getOrCreatePanel('viewer', title || 'HTML Viewer', viewColumn);

        await this.loadHtmlIntoPanel(panelSurface(panel), filePath, title, height);
        // Don't override user's manual panel placement
        panel.reveal(undefined, true);
    }

    private async showInPlotPane(filePath: string, title: string, height: number): Promise<void> {
        // Plot pane uses the same view column as plots
        const configured = util.config().get<string>('krarkode.plot.viewColumn');
        if (configured === 'Disable') {
            return;
        }
        // In the side bar, HTML "plots" (htmlwidgets) go to the Viewer, as in Positron.
        if (this.useSideBar()) {
            await this.showInSideBar(filePath, title, height);
            return;
        }

        const viewColumn = this.asViewColumn(configured, vscode.ViewColumn.Two);
        const panel = this.getOrCreatePanel('plot', title || 'Plot', viewColumn);

        await this.loadHtmlIntoPanel(panelSurface(panel), filePath, title, height);
        // Don't override user's manual panel placement
        panel.reveal(undefined, true);
    }

    private async openInEditor(filePath: string): Promise<void> {
        const doc = await vscode.workspace.openTextDocument(filePath);
        await vscode.window.showTextDocument(doc, { preview: false });
    }

    private async loadHtmlIntoPanel(
        panel: WebviewSurface,
        filePath: string,
        title: string,
        _height: number,
    ): Promise<void> {
        try {
            let htmlContent = await fs.promises.readFile(filePath, 'utf8');

            // Get the directory of the HTML file for resource loading
            const baseDir = path.dirname(filePath);
            const baseUri = panel.webview.asWebviewUri(vscode.Uri.file(baseDir));

            // Inject base tag to resolve relative paths
            // Also add CSP meta tag for security. 'unsafe-eval': Vega (Altair charts)
            // compiles its expressions with new Function; the page already runs its own
            // inline scripts, so eval gives it nothing more, and it is the user's own
            // output in an isolated webview. Scripts from the web stay blocked.
            const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${panel.webview.cspSource} data: file: https:; style-src ${panel.webview.cspSource} 'unsafe-inline'; script-src 'unsafe-inline' 'unsafe-eval' ${panel.webview.cspSource}; font-src ${panel.webview.cspSource} data:;">`;
            const baseTag = `<base href="${baseUri}/">`;

            // Insert base and csp tags into head
            if (htmlContent.includes('<head>')) {
                htmlContent = htmlContent.replace('<head>', `<head>\n${cspMeta}\n${baseTag}`);
            } else if (htmlContent.includes('<html>')) {
                htmlContent = htmlContent.replace('<html>', `<html>\n<head>${cspMeta}\n${baseTag}</head>`);
            } else {
                htmlContent = `<!DOCTYPE html><html><head>${cspMeta}\n${baseTag}</head><body>${htmlContent}</body></html>`;
            }

            panel.webview.html = htmlContent;

            if (title) {
                panel.setTitle(title);
            }
        } catch (err) {
            getLogger().log(
                'ui',
                LogCategory.Html,
                'error',
                `Failed to load HTML file: ${filePath}, error: ${String(err)}`,
            );
            panel.webview.html = `<html><body><p>Failed to load HTML file: ${filePath}</p><p>${String(err)}</p></body></html>`;
        }
    }

    private getOrCreatePanel(type: string, title: string, viewColumn: vscode.ViewColumn): vscode.WebviewPanel {
        const panelKey = `${type}:${title}`;
        const existing = this.panels.get(panelKey);
        if (existing) {
            return existing;
        }

        const panel = vscode.window.createWebviewPanel(
            `arkHtml${type}`,
            title,
            {
                preserveFocus: true,
                viewColumn,
            },
            {
                enableScripts: true,
                enableFindWidget: true,
                retainContextWhenHidden: true,
                localResourceRoots: [vscode.Uri.file('/')], // Allow loading from any local path
            },
        );

        panel.onDidDispose(() => {
            this.panels.delete(panelKey);
        });

        this.panels.set(panelKey, panel);
        return panel;
    }

    private getViewColumn(): vscode.ViewColumn {
        const configured = util.config().get<string>('krarkode.html.viewColumn');
        return this.asViewColumn(configured, vscode.ViewColumn.Two);
    }

    private asViewColumn(value: string | undefined, defaultColumn: vscode.ViewColumn): vscode.ViewColumn {
        switch (value) {
            case 'Active':
                return vscode.ViewColumn.Active;
            case 'Beside':
                return vscode.ViewColumn.Beside;
            case 'One':
                return vscode.ViewColumn.One;
            case 'Two':
                return vscode.ViewColumn.Two;
            case 'Three':
                return vscode.ViewColumn.Three;
            default:
                return defaultColumn;
        }
    }

    dispose(): void {
        for (const panel of this.panels.values()) {
            panel.dispose();
        }
        this.panels.clear();
        this.outputChannel.dispose();
    }
}
