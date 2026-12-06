import { describe, expect, test, vi } from 'vitest';

const vscodeMock = vi.hoisted(() => {
    const panels: Array<{ title: string; column: unknown; webview: { html: string }; reveal: ReturnType<typeof vi.fn> }> = [];
    return {
        panels,
        module: {
            ViewColumn: { Active: -1, Beside: -2, One: 1, Two: 2 },
            Uri: {
                parse: (url: string) => {
                    const u = new URL(url);
                    return { scheme: u.protocol.slice(0, -1), authority: u.host, toString: () => url };
                },
                file: (p: string) => ({ fsPath: p }),
            },
            env: {
                asExternalUri: async (uri: { toString: () => string }) => ({
                    toString: () => uri.toString().replace('http://127.0.0.1:', 'https://host.example/proxy/'),
                }),
                openExternal: vi.fn(),
            },
            window: {
                createWebviewPanel: (_type: string, title: string, show: { viewColumn: unknown }) => {
                    const panel = { title, column: show.viewColumn, webview: { html: '' }, reveal: vi.fn(), onDidDispose: () => ({ dispose() {} }) };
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
});
