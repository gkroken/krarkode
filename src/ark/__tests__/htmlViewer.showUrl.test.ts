import { describe, expect, test, vi } from 'vitest';

const vscodeMock = vi.hoisted(() => {
    const panels: Array<{ title: string; column: unknown; webview: { html: string }; reveal: ReturnType<typeof vi.fn> }> = [];
    const info = vi.fn();
    return {
        panels,
        info,
        module: {
            commands: { executeCommand: vi.fn(async () => undefined) },
            ViewColumn: { Active: -1, Beside: -2, One: 1, Two: 2 },
            Uri: {
                parse: (url: string) => {
                    const u = new URL(url);
                    return { scheme: u.protocol.slice(0, -1), authority: u.host, toString: () => url };
                },
                file: (p: string) => ({ fsPath: p, toString: () => `file://${p}` }),
            },
            env: {
                asExternalUri: async (uri: { toString: () => string }) => ({
                    toString: () => uri.toString().replace('http://127.0.0.1:', 'https://host.example/proxy/'),
                }),
                openExternal: vi.fn(),
            },
            window: {
                showInformationMessage: info,
                createWebviewPanel: (_type: string, title: string, show: { viewColumn: unknown }) => {
                    const webview = { html: '', cspSource: 'vscode-webview:', asWebviewUri: (u: { fsPath: string }) => ({ toString: () => `wv:${u.fsPath}` }) };
                    const panel = { title, column: show.viewColumn, webview, reveal: vi.fn(), onDidDispose: () => ({ dispose() {} }) };
                    panels.push(panel);
                    return panel;
                },
            },
        },
    };
});
vi.mock('vscode', () => vscodeMock.module);
vi.mock('../../logging/logger', () => ({
    getLogger: () => ({ log: vi.fn(), createChannel: () => ({ appendLine: vi.fn() }) }),
    LogCategory: { Html: 'html' },
}));
vi.mock('../../util', () => ({ config: () => ({ get: () => 'SideBar' }) }));

import { HtmlViewer, isLocalHttpUrl, urlViewerHtml } from '../htmlViewer';

describe('show_url', () => {
    test.each([
        ['http', '127.0.0.1:7654', true],
        ['http', 'localhost:3838', true],
        ['https', '[::1]:8443', true],
        ['http', '0.0.0.0:8000', true],
        ['https', 'example.org', false],
        ['http', 'localhost.example.org:80', false],
        ['file', '', false],
    ])('%s://%s is local: %s', (scheme, authority, local) => {
        expect(isLocalHttpUrl({ scheme, authority })).toBe(local);
    });

    test('the Viewer frames the proxied URL, shows the app URL, and allows only that origin', () => {
        const html = urlViewerHtml('https://host.example/s/abc/proxy/7654/', 'http://127.0.0.1:7654/?a=1&b="2"');
        expect(html).toContain('<iframe id="app" src="https://host.example/s/abc/proxy/7654/"');
        expect(html).toContain("frame-src https://host.example;");
        expect(html).toContain('http://127.0.0.1:7654/?a=1&amp;b=&quot;2&quot;');
        expect(html).not.toContain('b="2"');
    });

    test('an app opens in one editor tab beside the code, not the side bar Viewer, and the tab is reused', async () => {
        const viewer = new HtmlViewer();
        viewer.createSideBarSlot('krarkodeViewer');
        await viewer.showUrl('http://127.0.0.1:7385/');
        await viewer.showUrl('http://127.0.0.1:6965/');
        expect(vscodeMock.panels).toHaveLength(1);
        const [panel] = vscodeMock.panels;
        expect(panel.column).toBe(vscodeMock.module.ViewColumn.Beside);
        expect(panel.title).toBe('localhost:6965');
        expect(panel.webview.html).toContain('src="https://host.example/proxy/6965/"');
        expect(panel.reveal).toHaveBeenCalledTimes(2);
    });

    test("the Viewer's Open in Editor shows its last HTML in an editor tab beside; with nothing shown, it says so", async () => {
        const fs = await import('fs');
        const os = await import('os');
        const path = await import('path');
        vscodeMock.panels.length = 0;
        const viewer = new HtmlViewer();
        viewer.createSideBarSlot('krarkodeViewer');
        await viewer.openViewerInEditor();
        expect(vscodeMock.info).toHaveBeenCalledWith('The Viewer has nothing to open yet.');
        expect(vscodeMock.panels).toHaveLength(0);

        const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-')), 'chart.html');
        fs.writeFileSync(file, '<html><head></head><body>the chart</body></html>');
        await viewer.showHtmlFile({ path: file, title: 'Altair', destination: 'viewer', height: 0 } as never);
        expect(vscodeMock.panels).toHaveLength(0); // the side bar, not an editor tab
        await viewer.openViewerInEditor();
        expect(vscodeMock.panels).toHaveLength(1);
        const [panel] = vscodeMock.panels;
        expect(panel.column).toBe(vscodeMock.module.ViewColumn.Beside);
        expect(panel.title).toBe('Altair');
        expect(panel.webview.html).toContain('the chart');
        expect(panel.reveal).toHaveBeenCalled();
    });
});
