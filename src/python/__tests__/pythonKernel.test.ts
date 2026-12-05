import { describe, expect, test, vi } from 'vitest';

vi.mock('vscode', () => ({ extensions: { getExtension: vi.fn() }, Uri: { file: vi.fn() } }));

import { pythonKernelCommand, pythonStartupScript } from '../pythonKernel';

describe('starting a Python kernel', () => {
    test('the startup script loads the Variables extension, then announces the PID', () => {
        const script = pythonStartupScript('Python', '/s/announce.json', '/home/u/proj', '/ext/resources/python');
        expect(script).toContain('sys.path.append("/ext/resources/python")');
        expect(script.indexOf("load_extension('krarkode_ipython')")).toBeLessThan(script.indexOf('os.replace('));
        expect(script).toContain('os.chdir("/home/u/proj")');
        expect(script).toContain('"pid": os.getpid()');
    });

    test('paths are quoted for the shell', () => {
        expect(pythonKernelCommand("/v env/bin/python", "/c/it's.json", '/s/startup.py')).toBe(
            "exec '/v env/bin/python' -m ipykernel_launcher -f '/c/it'\\''s.json' --IPKernelApp.exec_files='/s/startup.py'",
        );
    });
});
