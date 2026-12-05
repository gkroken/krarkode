import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import * as util from '../util';
import type { ShowHtmlFileParams } from './sidecarManager';
import { getLogger, LogCategory } from '../logging/logger';
import { panelSurface, SideBarSlot, WebviewSurface } from './webviewSurface';

const EMPTY_VIEWER = `<!DOCTYPE html><html><body style="color: var(--vscode-descriptionForeground); font-family: var(--vscode-font-family); padding: 1em;">HTML output from R (htmlwidgets, reports) shows here.</body></html>`;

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
    /** What to show once VS Code has created the Viewer view. */
    private pending: { filePath: string; title: string; height: number } | undefined;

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
                    void this.loadHtmlIntoPanel(surface, pending.filePath, pending.title, pending.height);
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
        if (this.viewSurface) {
            await this.loadHtmlIntoPanel(this.viewSurface, filePath, title, height);
            await this.sideBar!.open();
        } else {
            this.pending = { filePath, title, height };
            await this.sideBar!.open();
        }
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
            // Also add CSP meta tag for security
            const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${panel.webview.cspSource} data: file: https:; style-src ${panel.webview.cspSource} 'unsafe-inline'; script-src 'unsafe-inline' ${panel.webview.cspSource}; font-src ${panel.webview.cspSource} data:;">`;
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
