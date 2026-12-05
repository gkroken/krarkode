// Where a webview shows: an editor tab (WebviewPanel) or a view in the side bar
// (WebviewView), like Positron's Plots and Viewer panes. The plot manager and the
// HTML viewer talk to a surface and don't mind which.

import * as vscode from 'vscode';

export interface WebviewSurface {
    readonly webview: vscode.Webview;
    readonly onDidDispose: vscode.Event<void>;
    /** Shows it without taking focus from the editor. */
    reveal(): void;
    /** An editor tab closes; a side-bar view stays (it shows its empty state). */
    close(): void;
    /** A tab's title, or the view's description next to its name. */
    setTitle(title: string): void;
    readonly kind: 'panel' | 'view';
}

export function panelSurface(panel: vscode.WebviewPanel): WebviewSurface {
    return {
        kind: 'panel',
        webview: panel.webview,
        onDidDispose: panel.onDidDispose,
        reveal: () => panel.reveal(undefined, true),
        close: () => panel.dispose(),
        setTitle: (title) => {
            panel.title = title;
        },
    };
}

/**
 * A side-bar webview view, created by VS Code when it is first shown. `open()`
 * shows it (creating it if needed) and gives keyboard focus back to the editor.
 */
export class SideBarSlot implements vscode.WebviewViewProvider, vscode.Disposable {
    private view: vscode.WebviewView | undefined;
    private surface: WebviewSurface | undefined;
    private readonly disposables: vscode.Disposable[] = [];

    constructor(
        readonly viewId: string,
        private readonly options: vscode.WebviewOptions,
        private readonly onResolve: (surface: WebviewSurface) => void,
    ) {}

    resolveWebviewView(view: vscode.WebviewView): void {
        this.view = view;
        view.webview.options = this.options;
        const surface: WebviewSurface = {
            kind: 'view',
            webview: view.webview,
            onDidDispose: view.onDidDispose,
            reveal: () => view.show(true),
            close: () => undefined,
            setTitle: (title) => {
                view.description = title;
            },
        };
        this.surface = surface;
        this.disposables.push(
            view.onDidDispose(() => {
                if (this.view === view) {
                    this.view = undefined;
                    this.surface = undefined;
                }
            }),
        );
        this.onResolve(surface);
    }

    /** The surface, if VS Code has created the view. */
    get current(): WebviewSurface | undefined {
        return this.surface;
    }

    /** Shows the view without moving focus; creating it (first time) focuses it, see revealView. */
    async open(): Promise<void> {
        if (this.view) {
            this.view.show(true);
            return;
        }
        await revealView(this.viewId);
    }

    get isCreated(): boolean {
        return this.view !== undefined;
    }

    dispose(): void {
        for (const d of this.disposables) {
            d.dispose();
        }
    }
}

/**
 * Shows a view, creating it if VS Code hasn't yet. VS Code can only create a view by
 * focusing it, so this focuses it; session start creates the side-bar views once
 * (sessionManager), and after that `open()` never moves focus.
 */
export async function revealView(viewId: string): Promise<void> {
    await vscode.commands.executeCommand(`${viewId}.focus`);
}
