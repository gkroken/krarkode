import * as vscode from 'vscode';
import { VariablesService } from './variablesService';
import { VariablesEvent } from './protocol';
import { getNonce } from '../util';

export class VariablesManager implements vscode.WebviewViewProvider, vscode.Disposable {
    public static readonly viewType = 'krarkodeVariables';
    private _view?: vscode.WebviewView;
    private readonly disposables: vscode.Disposable[] = [];

    /** The service shown: the Console session's, or the active notebook's kernel's. */
    private _service: VariablesService;
    private _description: string | undefined;

    constructor(
        private readonly _extensionUri: vscode.Uri,
        service: VariablesService,
    ) {
        this._service = service;
        this.addSource(service);
    }

    /** Another source of variables (a notebook's kernel); shown once setSource picks it. */
    public addSource(service: VariablesService): void {
        this.disposables.push(
            service.onDidReceiveUpdate((e) => {
                if (service === this._service) {
                    this.updateView(e);
                }
            }),
        );
    }

    /**
     * Shows another source's variables, as Positron's Variables follows the foreground
     * session: a notebook's while it is the active editor, else the Console's session.
     * `description` names it in the view's title ("analysis.ipynb").
     */
    public setSource(service: VariablesService, description?: string): void {
        this._description = description;
        if (this._view) {
            this._view.description = description;
        }
        if (service === this._service) {
            return;
        }
        this._service = service;
        this.updateView({ method: 'connection', params: { connected: service.isConnected() } });
        service.refresh();
    }

    public resolveWebviewView(
        webviewView: vscode.WebviewView,
        context: vscode.WebviewViewResolveContext,
        _token: vscode.CancellationToken,
    ) {
        this._view = webviewView;
        webviewView.description = this._description;

        webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [this._extensionUri],
        };

        webviewView.webview.html = this._getHtmlForWebview(webviewView.webview);

        this.disposables.push(webviewView.webview.onDidReceiveMessage((data) => {
            switch (data.type) {
                case 'ready':
                    this.updateView({
                        method: 'connection',
                        params: { connected: this._service.isConnected() },
                    });
                    this._service.refresh();
                    break;
                case 'view':
                    this._service.view(data.path);
                    break;
                case 'inspect':
                    this._service.inspect(data.path);
                    break;
                case 'refresh':
                    this._service.refresh();
                    break;
            }
        }));

        // Initial state is sent when the webview signals ready.
    }

    private updateView(event: VariablesEvent) {
        if (this._view) {
            this._view.webview.postMessage({ type: 'update', event });
        }
    }

    dispose() {
        for (const d of this.disposables) {
            d.dispose();
        }
        this.disposables.length = 0;
    }

    private _getHtmlForWebview(webview: vscode.Webview) {
        // Load webview assets from dist
        const scriptUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this._extensionUri, 'dist', 'html', 'variables', 'variables.js'),
        );

        const nonce = getNonce();

        // Svelte injects component styles at runtime (css: 'injected'),
        // so 'unsafe-inline' is needed for style-src.
        return `<!DOCTYPE html>
            <html lang="en">
            <head>
                <meta charset="UTF-8">
                <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
                <meta name="viewport" content="width=device-width, initial-scale=1.0">
                <title>Variables</title>
            </head>
            <body>
                <div id="svelte-root"></div>
                <script nonce="${nonce}" src="${scriptUri}"></script>
            </body>
            </html>`;
    }
}
