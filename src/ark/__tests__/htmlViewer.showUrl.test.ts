import { describe, expect, test, vi } from 'vitest';

vi.mock('vscode', () => ({}));
vi.mock('../../logging/logger', () => ({
    getLogger: () => ({ log: vi.fn(), createChannel: () => ({ appendLine: vi.fn() }) }),
    LogCategory: { Html: 'html' },
}));
vi.mock('../../util', () => ({ config: () => ({ get: () => undefined }) }));

import { isLocalHttpUrl, urlViewerHtml } from '../htmlViewer';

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
});
