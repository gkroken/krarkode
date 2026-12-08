import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { panelSurface, SideBarSlot, WebviewSurface } from './webviewSurface';
import { getExtensionContext } from '../context';
import type { PlotRenderResult } from './arkCommBackend';
import * as util from '../util';
import { getNonce } from '../util';
import { getLogger, LogCategory } from '../logging/logger';
import { getActiveSessionName, getSessionDir, getSessionsDir } from './sessionRegistry';

interface PlotEntry {
    id: string;
    timestamp: number;
    base64Data: string;
    mimeType: string;
    displayId?: string;
    renderable?: boolean;
    renderFormat?: 'png' | 'svg';
}

type PreviewLayout = 'multirow' | 'scroll' | 'hidden';

export interface DynamicPlotSource {
    readonly onDidOpenPlot: vscode.Event<{ plotId: string; preRender?: PlotRenderResult }>;
    readonly onDidClosePlot: vscode.Event<{ plotId: string }>;
    renderPlot(
        id: string,
        size: { width: number; height: number },
        pixelRatio: number,
        format: 'png' | 'svg' | 'pdf',
    ): Promise<PlotRenderResult>;
}

export class PlotManager implements vscode.Disposable {
    /** Where the plots show: an editor tab, or the Plots view in the side bar. */
    private panel: WebviewSurface | undefined;
    private sideBar: SideBarSlot | undefined;
    private readonly plots: PlotEntry[] = [];
    private currentIndex = -1;
    private currentZoom = 100;
    private fullWindow = false;
    private previewLayout: PreviewLayout = 'multirow';
    /** The user picked a thumbnail layout; until then the side bar shows the plot alone. */
    private layoutChosen = false;
    private renderSource?: DynamicPlotSource;
    private renderTimeout?: NodeJS.Timeout;
    private lastRenderSize: { width: number; height: number; dpr: number } | undefined;
    private readonly disposables: vscode.Disposable[] = [];
    private maxHistory: number;
    private webviewReady = false;
    private saveTimeout?: NodeJS.Timeout;
    private readonly outputChannel = getLogger().createChannel('ui', LogCategory.Plot);
    /** Current R session name — determines per-session storage directory. */
    private sessionName: string | undefined;

    constructor(renderSource?: DynamicPlotSource) {
        this.maxHistory = util.config().get<number>('krarkode.plot.maxHistory') ?? 50;
        this.renderSource = renderSource;
        if (renderSource) {
            this.disposables.push(
                renderSource.onDidOpenPlot((event) => this.addDynamicPlot(event.plotId, event.preRender)),
                renderSource.onDidClosePlot((event) => this.removePlot(event.plotId)),
            );
        }
        this.loadPlotHistory();
    }

    public setMaxHistory(value: number): void {
        this.maxHistory = Math.max(1, value);
        this.trimPlotHistory();
        if (this.currentIndex >= this.plots.length) {
            this.currentIndex = this.plots.length - 1;
        }
        if (this.panel) {
            this.renderWebview();
        }
    }

    private trimPlotHistory(): string[] {
        const evictedPlotIds: string[] = [];
        while (this.plots.length > this.maxHistory) {
            const evictedPlot = this.plots.shift();
            if (evictedPlot) {
                evictedPlotIds.push(evictedPlot.id);
            }
            if (this.currentIndex > 0) {
                this.currentIndex--;
            }
        }
        return evictedPlotIds;
    }

    public addPlot(base64Data: string, mimeType: string = 'image/png', displayId?: string): void {
        const configured = util.config().get<string>('krarkode.plot.viewColumn');
        if (configured === 'Disable') {
            return;
        }

        const entry: PlotEntry = {
            id: `plot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            timestamp: Date.now(),
            base64Data,
            mimeType,
            displayId,
            renderable: false,
            renderFormat: mimeType === 'image/svg+xml' ? 'svg' : 'png',
        };

        if (displayId) {
            const existingIndex = this.plots.findIndex((plot) => plot.displayId === displayId);
            if (existingIndex >= 0) {
                const existing = this.plots[existingIndex];
                this.plots[existingIndex] = { ...entry, id: existing.id };
                if (this.panel) {
                    this.postWebviewMessage({
                        message: 'updatePlot',
                        plotId: existing.id,
                        base64Data: this.plots[existingIndex].base64Data,
                        mimeType: this.plots[existingIndex].mimeType,
                    });
                    this.focusPlotByIndex(existingIndex);
                }
                this.scheduleSavePlotHistory();
                return;
            }
        }

        this.plots.push(entry);
        const evictedPlotIds = this.trimPlotHistory();

        this.currentIndex = this.plots.length - 1;
        const hadPanel = !!this.panel;
        this.showPanel();

        if (this.panel && hadPanel && this.webviewReady) {
            for (const plotId of evictedPlotIds) {
                this.postWebviewMessage({ message: 'hidePlot', plotId });
            }
            this.postWebviewMessage({
                message: 'addPlot',
                plotId: entry.id,
                base64Data: entry.base64Data,
                mimeType: entry.mimeType,
                isActive: true,
            });
            this.focusPlotByIndex(this.currentIndex);
        }
        this.updateWebviewState();
        this.scheduleSavePlotHistory();
    }

    private addDynamicPlot(plotId: string, preRender?: PlotRenderResult): void {
        const configured = util.config().get<string>('krarkode.plot.viewColumn');
        if (configured === 'Disable') {
            return;
        }

        const hasRenderablePreRender = preRender?.format === 'png' || preRender?.format === 'svg';
        const preRenderFormat = preRender?.format === 'svg' ? 'svg' : preRender?.format === 'png' ? 'png' : undefined;
        const mimeType = hasRenderablePreRender ? (preRender?.mimeType ?? 'image/png') : 'image/png';
        const entry: PlotEntry = {
            id: plotId,
            timestamp: Date.now(),
            base64Data: hasRenderablePreRender ? (preRender?.data ?? '') : '',
            mimeType,
            renderable: true,
            renderFormat: preRenderFormat ?? (mimeType === 'image/svg+xml' ? 'svg' : 'png'),
        };

        this.plots.push(entry);
        const evictedPlotIds = this.trimPlotHistory();

        this.currentIndex = this.plots.length - 1;
        const hadPanel = !!this.panel;
        this.showPanel();

        if (this.panel && hadPanel && this.webviewReady) {
            for (const plotId of evictedPlotIds) {
                this.postWebviewMessage({ message: 'hidePlot', plotId });
            }
            this.postWebviewMessage({
                message: 'addPlot',
                plotId: entry.id,
                base64Data: entry.base64Data,
                mimeType: entry.mimeType,
                isActive: true,
            });
            this.focusPlotByIndex(this.currentIndex);
        }
        this.updateWebviewState();
        this.scheduleSavePlotHistory();
        if (!preRender?.data && this.lastRenderSize) {
            // Only render immediately if we already know the panel size.
            // For newly-created panels, the webview will send a resize
            // message once it has measured its actual layout dimensions.
            this.scheduleRender(true);
        }
    }

    public getPlotCount(): number {
        return this.plots.length;
    }

    public clearHistory(): void {
        this.outputChannel.appendLine(`Clearing plot history (${this.plots.length} plots)`);
        this.plots.length = 0;
        this.currentIndex = -1;
        this.sessionName = undefined;
        if (this.renderTimeout) {
            clearTimeout(this.renderTimeout);
            this.renderTimeout = undefined;
        }
        this.renderWebview();
        this.scheduleSavePlotHistory();
    }

    /**
     * Switch to a different session's plot history.
     * Saves current session state, loads new session state.
     * On window reload we reconnect to the same session — history is kept.
     */
    public switchSession(newSessionName: string | undefined): void {
        if (newSessionName && newSessionName === this.sessionName) {
            this.outputChannel.appendLine(
                `Reconnecting to same session "${newSessionName}" — keeping ${this.plots.length} persisted plots`,
            );
            return;
        }
        this.outputChannel.appendLine(
            `Session changed from "${this.sessionName ?? '(none)'}" to "${newSessionName ?? '(none)'}"`,
        );
        // Save current session's state before switching
        if (this.saveTimeout) {
            clearTimeout(this.saveTimeout);
            this.saveTimeout = undefined;
        }
        this.savePlotHistorySync();

        // Clear in-memory state
        this.plots.length = 0;
        this.currentIndex = -1;
        if (this.renderTimeout) {
            clearTimeout(this.renderTimeout);
            this.renderTimeout = undefined;
        }

        // Load new session's state
        this.sessionName = newSessionName;
        if (newSessionName) {
            this.loadSessionPlots();
        }

        if (this.plots.length === 0 && this.panel?.kind === 'panel') {
            // No plots for this session — close the panel entirely
            this.outputChannel.appendLine('No plots for new session; closing panel');
            this.panel.close();
        } else {
            this.renderWebview();
        }
    }

    /** Load plots from the current session's history file into memory. */
    private loadSessionPlots(): void {
        const historyPath = this.getPlotHistoryPath();
        try {
            if (!fs.existsSync(historyPath)) {
                return;
            }
            const content = fs.readFileSync(historyPath, 'utf8');
            const data = JSON.parse(content) as {
                plots: PlotEntry[];
                currentIndex: number;
                zoom?: number;
            };
            if (!Array.isArray(data.plots)) {
                return;
            }
            for (const entry of data.plots) {
                if (entry.id && entry.base64Data && entry.mimeType) {
                    this.plots.push(entry);
                }
            }
            const evictedCount = this.trimPlotHistory().length;
            if (this.plots.length > 0) {
                const restoredIndex = (data.currentIndex ?? data.plots.length - 1) - evictedCount;
                this.currentIndex = Math.min(Math.max(0, restoredIndex), this.plots.length - 1);
                if (typeof data.zoom === 'number') {
                    this.currentZoom = data.zoom;
                }
                this.outputChannel.appendLine(
                    `Loaded ${this.plots.length} plots for session "${this.sessionName}" (active: ${this.currentIndex + 1}, zoom: ${this.currentZoom}%)`,
                );
            }
        } catch (err) {
            getLogger().log('ui', LogCategory.Plot, 'warn', `Failed to load session plots: ${String(err)}`);
        }
    }

    public previousPlot(): void {
        if (this.currentIndex > 0) {
            this.currentIndex--;
            this.focusPlotByIndex(this.currentIndex);
            this.scheduleSavePlotHistory();
        }
    }

    public nextPlot(): void {
        if (this.currentIndex < this.plots.length - 1) {
            this.currentIndex++;
            this.focusPlotByIndex(this.currentIndex);
            this.scheduleSavePlotHistory();
        }
    }

    public setZoom(zoom: number): void {
        this.currentZoom = Math.max(10, Math.min(500, zoom));
        this.postWebviewMessage({
            message: 'setZoom',
            zoom: this.currentZoom,
        });
        this.updateWebviewState();
        this.scheduleRender(true);
        this.scheduleSavePlotHistory();
    }

    public async savePlot(): Promise<void> {
        if (this.currentIndex < 0 || this.currentIndex >= this.plots.length) {
            void vscode.window.showWarningMessage('No plot to save');
            return;
        }

        const plot = this.plots[this.currentIndex];
        type PlotSaveFormat = 'png' | 'svg' | 'pdf';

        const currentFormat: PlotSaveFormat = plot.mimeType === 'image/svg+xml' ? 'svg' : 'png';
        const isRenderable = !!this.renderSource && !!plot.renderable;
        const formatOptions: PlotSaveFormat[] = isRenderable ? ['png', 'svg', 'pdf'] : [currentFormat];
        const orderedFormats = [currentFormat, ...formatOptions.filter((format) => format !== currentFormat)];

        let targetFormat: PlotSaveFormat = currentFormat;
        if (orderedFormats.length > 1) {
            const formatItems: Array<vscode.QuickPickItem & { format: PlotSaveFormat }> = orderedFormats.map(
                (format) => {
                    const label = format === 'png' ? 'PNG Image' : format === 'svg' ? 'SVG Image' : 'PDF Document';
                    const description = format === currentFormat ? 'Current render' : 'Render from Ark';
                    return {
                        label,
                        description,
                        format,
                    };
                },
            );
            const picked = await vscode.window.showQuickPick(formatItems, {
                placeHolder: 'Select plot export format',
            });
            if (!picked) {
                return;
            }
            targetFormat = picked.format;
        }

        const filterLabel =
            targetFormat === 'png' ? 'PNG Image' : targetFormat === 'svg' ? 'SVG Image' : 'PDF Document';
        const uri = await vscode.window.showSaveDialog({
            defaultUri: vscode.Uri.file(`plot-${this.currentIndex + 1}.${targetFormat}`),
            filters: {
                [filterLabel]: [targetFormat],
            },
        });

        if (!uri) {
            return;
        }

        try {
            let data = plot.base64Data;
            if (!data || targetFormat !== currentFormat) {
                if (!isRenderable || !this.renderSource) {
                    void vscode.window.showWarningMessage('Plot data is not ready for the requested format');
                    return;
                }
                const renderSize = this.lastRenderSize ?? { width: 800, height: 600, dpr: 1 };
                const { size, pixelRatio } = this.buildRenderRequest(renderSize, targetFormat);
                const result = await this.renderSource.renderPlot(plot.id, size, pixelRatio, targetFormat);
                data = result.data;
            }

            if (!data) {
                void vscode.window.showWarningMessage('Plot data is not ready to save');
                return;
            }

            this.outputChannel.appendLine(`Saving plot ${plot.id} as ${targetFormat} to ${uri.fsPath}`);
            const buffer = Buffer.from(data, 'base64');
            await fs.promises.writeFile(uri.fsPath, buffer);
            void vscode.window.showInformationMessage(`Plot saved to ${uri.fsPath}`);
        } catch (err) {
            void vscode.window.showErrorMessage(`Failed to save plot: ${String(err)}`);
        }
    }

    public async openInBrowser(): Promise<void> {
        if (this.currentIndex < 0 || this.currentIndex >= this.plots.length) {
            void vscode.window.showWarningMessage('No plot to open');
            return;
        }

        const plot = this.plots[this.currentIndex];
        const ext = plot.mimeType === 'image/svg+xml' ? 'svg' : 'png';

        // A private folder (mkdtemp), not a shared /tmp/krarkode-plots another user could
        // make first and fill with symlinks (as krarkode-2956833-F1).
        const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'krarkode-plot-'));
        const tempFile = path.join(tempDir, `plot.${ext}`);

        const buffer = Buffer.from(plot.base64Data, 'base64');
        await fs.promises.writeFile(tempFile, buffer);

        await vscode.env.openExternal(vscode.Uri.file(tempFile));
    }

    public dispose(): void {
        // Flush pending save immediately on dispose
        if (this.saveTimeout) {
            clearTimeout(this.saveTimeout);
            this.saveTimeout = undefined;
            this.savePlotHistorySync();
        }
        if (this.panel?.kind === 'panel') {
            this.panel.close();
        }
        this.panel = undefined;
        if (this.renderTimeout) {
            clearTimeout(this.renderTimeout);
            this.renderTimeout = undefined;
        }
        this.disposables.forEach((disposable) => disposable.dispose());
        this.disposables.length = 0;
        this.outputChannel.dispose();
    }

    /**
     * Restore a panel that VS Code deserialized after window reload.
     * The webview shell already exists; we just wire up event handlers
     * and set the HTML content. Plot data is loaded from the per-session
     * history file during construction.
     */
    public restorePanel(panel: vscode.WebviewPanel): void {
        if (this.panel || this.useSideBar()) {
            panel.dispose();
            return;
        }
        panel.webview.options = {
            enableScripts: true,
            localResourceRoots: [
                vscode.Uri.joinPath(getExtensionContext().extensionUri, 'dist', 'html', 'plotViewer'),
            ],
        };
        this.initPanel(panelSurface(panel));
        this.outputChannel.appendLine(
            `Restored plot panel from serializer (${this.plots.length} plots loaded)`,
        );
    }

    private showPanel(): void {
        const configured = util.config().get<string>('krarkode.plot.viewColumn');
        if (configured === 'Disable') {
            return;
        }

        if (this.useSideBar()) {
            if (this.panel) {
                this.panel.reveal();
                this.updateWebviewState();
            } else {
                // VS Code creates the view; its surface arrives through attachSideBar's callback.
                void this.sideBar!.open();
            }
            return;
        }

        const viewColumn = this.asViewColumn(configured, vscode.ViewColumn.Two);

        if (!this.panel) {
            const panel = vscode.window.createWebviewPanel(
                'arkPlotManager',
                'Ark Plots',
                { preserveFocus: true, viewColumn },
                {
                    enableScripts: true,
                    retainContextWhenHidden: true,
                    localResourceRoots: [
                        vscode.Uri.joinPath(getExtensionContext().extensionUri, 'dist', 'html', 'plotViewer'),
                    ],
                },
            );
            this.initPanel(panelSurface(panel));
        }

        // Only use configured viewColumn for initial creation;
        // don't override user's manual panel placement
        this.panel!.reveal();
        this.updateWebviewState();
    }

    /** krarkode.plot.viewColumn = SideBar (the default): plots in the side bar's Plots view. */
    private useSideBar(): boolean {
        return this.sideBar !== undefined && util.config().get<string>('krarkode.plot.viewColumn') === 'SideBar';
    }

    /** The side bar's Plots view; when VS Code creates it, it becomes where plots show. */
    public createSideBarSlot(viewId: string): SideBarSlot {
        this.sideBar = new SideBarSlot(
            viewId,
            {
                enableScripts: true,
                localResourceRoots: [
                    vscode.Uri.joinPath(getExtensionContext().extensionUri, 'dist', 'html', 'plotViewer'),
                ],
            },
            (surface) => {
                if (this.panel?.kind === 'panel') {
                    this.panel.close();
                }
                this.initPanel(surface);
            },
        );
        return this.sideBar;
    }

    /** Wire up event handlers and render HTML for the given surface. */
    private initPanel(panel: WebviewSurface): void {
        this.panel = panel;
        this.webviewReady = false;
        if (!this.layoutChosen) {
            // A side-bar view is short: thumbnails would leave the plot little room.
            this.previewLayout = panel.kind === 'view' ? 'hidden' : 'multirow';
        }

        panel.onDidDispose(() => {
            if (this.panel === panel) {
                this.panel = undefined;
                this.webviewReady = false;
            }
        });

        this.panel.webview.onDidReceiveMessage(
            (message: {
                message: string;
                command?: string;
                plotId?: string;
                value?: number;
                width?: number;
                height?: number;
                dpr?: number;
                userTriggered?: boolean;
            }) => {
                if (message.message === 'ready') {
                    // Svelte app mounted — send all existing plots and state
                    this.webviewReady = true;
                    for (let i = 0; i < this.plots.length; i++) {
                        const plot = this.plots[i];
                        this.postWebviewMessage({
                            message: 'addPlot',
                            plotId: plot.id,
                            base64Data: plot.base64Data,
                            mimeType: plot.mimeType,
                            isActive: i === this.currentIndex,
                        });
                    }
                    this.updateWebviewState();
                    return;
                }
                if (message.message === 'resize') {
                    if (typeof message.width === 'number' && typeof message.height === 'number') {
                        this.handleResize({
                            width: message.width,
                            height: message.height,
                            dpr: typeof message.dpr === 'number' ? message.dpr : 1,
                            userTriggered: !!message.userTriggered,
                        });
                    }
                    return;
                }
                if (message.message !== 'command' || !message.command) {
                    return;
                }
                switch (message.command) {
                    case 'previous':
                        this.previousPlot();
                        break;
                    case 'next':
                        this.nextPlot();
                        break;
                    case 'zoomIn':
                        this.setZoom(this.currentZoom + 25);
                        break;
                    case 'zoomOut':
                        this.setZoom(this.currentZoom - 25);
                        break;
                    case 'zoomReset':
                        this.setZoom(100);
                        break;
                    case 'save':
                        void this.savePlot();
                        break;
                    case 'openInBrowser':
                        void this.openInBrowser();
                        break;
                    case 'clear':
                        this.clearHistory();
                        break;
                    case 'goTo':
                        if (message.plotId) {
                            const index = this.plots.findIndex((plot) => plot.id === message.plotId);
                            if (index >= 0) {
                                this.currentIndex = index;
                                this.focusPlotByIndex(this.currentIndex);
                                this.scheduleSavePlotHistory();
                            }
                        }
                        break;
                    case 'hide':
                        if (message.plotId) {
                            this.hidePlot(message.plotId);
                        }
                        break;
                    case 'toggleFullWindow':
                        this.fullWindow = !this.fullWindow;
                        this.postWebviewMessage({
                            message: 'toggleFullWindow',
                            useFullWindow: this.fullWindow,
                        });
                        this.updateWebviewState();
                        break;
                    case 'toggleLayout':
                        this.cyclePreviewLayout();
                        break;
                }
            },
        );

        this.renderWebview();
    }

    private renderWebview(): void {
        if (!this.panel) {
            return;
        }

        // Reset ready flag — the new Svelte app will send 'ready' once mounted.
        this.webviewReady = false;
        this.panel.webview.html = this.renderHtml();
    }

    private renderHtml(): string {
        const webview = this.panel?.webview;
        if (!webview) {
            return '';
        }

        const nonce = getNonce();
        const scriptUri = webview.asWebviewUri(
            vscode.Uri.joinPath(getExtensionContext().extensionUri, 'dist', 'html', 'plotViewer', 'plotViewer.js'),
        );

        // Svelte injects component styles at runtime (css: 'injected'),
        // so 'unsafe-inline' is required for style-src.
        const styleUri = webview.asWebviewUri(
            vscode.Uri.joinPath(getExtensionContext().extensionUri, 'dist', 'html', 'plotViewer', 'plotViewer.css'),
        );
        const csp = `default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource} data:; script-src 'nonce-${nonce}';`;

        return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta http-equiv="Content-Security-Policy" content="${csp}">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <link href="${styleUri}" rel="stylesheet">
    <title>Ark Plots</title>
</head>
<body>
    <div id="svelte-root"></div>
    <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
    }

    private focusPlotByIndex(index: number): void {
        const plot = this.plots[index];
        if (!plot) {
            return;
        }

        this.postWebviewMessage({
            message: 'focusPlot',
            plotId: plot.id,
        });
        this.updateWebviewState();
        this.scheduleRender(true);
    }

    private hidePlot(plotId: string): void {
        this.removePlot(plotId);
    }

    private removePlot(plotId: string): void {
        const index = this.plots.findIndex((plot) => plot.id === plotId);
        if (index < 0) {
            return;
        }

        this.plots.splice(index, 1);
        if (this.currentIndex >= this.plots.length) {
            this.currentIndex = this.plots.length - 1;
        } else if (index < this.currentIndex) {
            this.currentIndex -= 1;
        }

        this.postWebviewMessage({
            message: 'hidePlot',
            plotId,
        });

        if (this.currentIndex >= 0) {
            this.focusPlotByIndex(this.currentIndex);
        } else {
            this.postWebviewMessage({
                message: 'focusPlot',
                plotId: '',
            });
        }

        this.updateWebviewState();
        this.scheduleSavePlotHistory();
    }

    private cyclePreviewLayout(): void {
        this.layoutChosen = true;
        switch (this.previewLayout) {
            case 'multirow':
                this.previewLayout = 'scroll';
                break;
            case 'scroll':
                this.previewLayout = 'hidden';
                break;
            case 'hidden':
                this.previewLayout = 'multirow';
                break;
        }

        this.postWebviewMessage({
            message: 'setLayout',
            layout: this.previewLayout,
        });
        this.updateWebviewState();
    }

    private handleResize(payload: { width: number; height: number; dpr: number; userTriggered: boolean }): void {
        this.lastRenderSize = {
            width: payload.width,
            height: payload.height,
            dpr: payload.dpr,
        };
        this.scheduleRender(payload.userTriggered);
    }

    private scheduleRender(userTriggered: boolean): void {
        if (!this.isActivePlotRenderable()) {
            return;
        }

        if (this.renderTimeout) {
            clearTimeout(this.renderTimeout);
        }

        const delay = userTriggered ? 0 : 150;
        if (delay === 0) {
            void this.renderActivePlot();
            return;
        }

        this.renderTimeout = setTimeout(() => {
            this.renderTimeout = undefined;
            void this.renderActivePlot();
        }, delay);
    }

    private isActivePlotRenderable(): boolean {
        const plot = this.plots[this.currentIndex];
        return !!this.renderSource && !!plot?.renderable;
    }

    private async renderActivePlot(): Promise<void> {
        if (!this.renderSource) {
            return;
        }

        const plot = this.plots[this.currentIndex];
        if (!plot?.renderable) {
            return;
        }

        if (!this.lastRenderSize) {
            // No size from webview yet — skip render and wait for resize message
            getLogger().log('ui', LogCategory.Plot, 'debug', 'Skipping render: no webview size available yet');
            return;
        }
        const renderSize = this.lastRenderSize;
        const format = plot.renderFormat ?? (plot.mimeType === 'image/svg+xml' ? 'svg' : 'png');
        const { size, pixelRatio } = this.buildRenderRequest(renderSize, format);
        const plotId = plot.id;

        try {
            const result = await this.renderSource.renderPlot(plotId, size, pixelRatio, format);
            const updated = this.plots.find((entry) => entry.id === plotId);
            if (!updated) {
                return;
            }
            updated.base64Data = result.data;
            updated.mimeType = result.mimeType;
            updated.renderFormat = result.format === 'svg' ? 'svg' : 'png';
            this.postWebviewMessage({
                message: 'updatePlot',
                plotId,
                base64Data: updated.base64Data,
                mimeType: updated.mimeType,
            });
            this.scheduleSavePlotHistory();
        } catch (err) {
            getLogger().log('ui', LogCategory.Plot, 'error', `Failed to render plot ${plotId}: ${String(err)}`);
        }
    }

    private buildRenderRequest(
        renderSize: { width: number; height: number; dpr: number },
        format: 'png' | 'svg' | 'pdf',
    ): { size: { width: number; height: number }; pixelRatio: number } {
        const zoomScale = this.currentZoom / 100;
        const width = Math.max(1, Math.round(renderSize.width * zoomScale));
        const height = Math.max(1, Math.round(renderSize.height * zoomScale));
        // When zooming out (zoomScale < 1), boost DPR so the rendered pixel count
        // stays close to the display area, keeping the image crisp despite stretch.
        const baseDpr = format === 'png' ? Math.max(0.1, renderSize.dpr) : 1;
        const pixelRatio = zoomScale < 1 ? baseDpr / zoomScale : baseDpr;
        return {
            size: { width, height },
            pixelRatio,
        };
    }

    private updateWebviewState(): void {
        if (!this.panel || !this.webviewReady) {
            return;
        }

        const hasPrevious = this.currentIndex > 0;
        const hasNext = this.currentIndex < this.plots.length - 1;
        this.postWebviewMessage({
            message: 'updateState',
            currentIndex: this.currentIndex,
            totalPlots: this.plots.length,
            zoom: this.currentZoom,
            hasPrevious,
            hasNext,
            fullWindow: this.fullWindow,
            layout: this.previewLayout,
        });
        this.postWebviewMessage({
            message: 'setZoom',
            zoom: this.currentZoom,
        });
    }

    private postWebviewMessage(message: Record<string, unknown>): void {
        void this.panel?.webview.postMessage(message);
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

    // -- Plot history persistence --

    private getPlotHistoryPath(session?: string): string {
        const name = session ?? this.sessionName;
        if (name) {
            return path.join(getSessionDir(name), 'plot-history.json');
        }
        // Fallback to shared dir (used during migration or before session is known)
        return path.join(getSessionsDir(), 'plot-history.json');
    }

    private loadPlotHistory(): void {
        // Determine session name from globalState (persists across reloads)
        this.sessionName = getActiveSessionName();

        // Migration: move legacy shared plot-history.json to per-session dir
        this.migrateLegacyPlotHistory();

        const historyPath = this.getPlotHistoryPath();
        try {
            if (!fs.existsSync(historyPath)) {
                return;
            }
            const content = fs.readFileSync(historyPath, 'utf8');
            const data = JSON.parse(content) as {
                plots: PlotEntry[];
                currentIndex: number;
                zoom?: number;
            };
            if (!Array.isArray(data.plots)) {
                return;
            }
            // Only restore plots that have actual image data
            for (const entry of data.plots) {
                if (entry.id && entry.base64Data && entry.mimeType) {
                    this.plots.push(entry);
                }
            }
            if (this.plots.length > 0) {
                this.currentIndex = Math.min(
                    Math.max(0, data.currentIndex ?? this.plots.length - 1),
                    this.plots.length - 1,
                );
                if (typeof data.zoom === 'number') {
                    this.currentZoom = data.zoom;
                }
                this.outputChannel.appendLine(
                    `Restored ${this.plots.length} plots from history (session: "${this.sessionName ?? 'unknown'}", active: ${this.currentIndex + 1}, zoom: ${this.currentZoom}%)`,
                );
            }
        } catch (err) {
            getLogger().log('ui', LogCategory.Plot, 'warn', `Failed to load plot history: ${String(err)}`);
        }
    }

    /**
     * Migrate legacy shared plot-history.json to per-session directory.
     * The old format stored sessionName inside the JSON; the new format
     * uses the directory path to scope per session.
     * TODO: Remove this migration in a future release.
     */
    private migrateLegacyPlotHistory(): void {
        const legacyPath = path.join(getSessionsDir(), 'plot-history.json');
        try {
            if (!fs.existsSync(legacyPath)) {
                return;
            }
            const content = fs.readFileSync(legacyPath, 'utf8');
            const data = JSON.parse(content) as {
                plots: PlotEntry[];
                currentIndex: number;
                zoom?: number;
                sessionName?: string;
            };
            if (!Array.isArray(data.plots) || data.plots.length === 0) {
                fs.unlinkSync(legacyPath);
                return;
            }
            const targetSession = data.sessionName;
            if (targetSession) {
                const targetPath = path.join(getSessionDir(targetSession), 'plot-history.json');
                if (!fs.existsSync(targetPath)) {
                    const { sessionName: _, ...rest } = data;
                    fs.writeFileSync(targetPath, JSON.stringify(rest));
                    this.outputChannel.appendLine(
                        `Migrated ${data.plots.length} plots from legacy location to session "${targetSession}"`,
                    );
                }
            }
            fs.unlinkSync(legacyPath);
        } catch (err) {
            getLogger().log('ui', LogCategory.Plot, 'warn', `Failed to migrate legacy plot history: ${String(err)}`);
        }
    }

    /** Debounced save — collapses rapid mutations into a single write. */
    private scheduleSavePlotHistory(): void {
        if (this.saveTimeout) {
            clearTimeout(this.saveTimeout);
        }
        this.saveTimeout = setTimeout(() => {
            this.saveTimeout = undefined;
            this.savePlotHistorySync();
        }, 500);
    }

    private savePlotHistorySync(): void {
        if (!this.sessionName) {
            return; // No session — nowhere to save
        }
        try {
            const historyPath = this.getPlotHistoryPath();
            const data = {
                plots: this.plots,
                currentIndex: this.currentIndex,
                zoom: this.currentZoom,
            };
            fs.writeFileSync(historyPath, JSON.stringify(data));
        } catch (err) {
            getLogger().log('ui', LogCategory.Plot, 'warn', `Failed to save plot history: ${String(err)}`);
        }
    }
}
