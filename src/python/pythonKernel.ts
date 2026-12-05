// Python sessions: which interpreter, whether it has ipykernel, and how to start it.
// A Python session runs ipykernel the way an R session runs Ark: in a tmux window,
// on a connection file, announcing its PID in a file (pythonStartupScript).

import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

const PYTHON_EXTENSION = 'ms-python.python';

interface PythonExtensionApi {
    environments?: {
        getActiveEnvironmentPath(resource?: vscode.Uri): { path: string } | undefined;
        resolveEnvironment(env: { path: string } | string): Promise<{ executable?: { uri?: vscode.Uri } } | undefined>;
    };
}

/**
 * The Python to run: the one the Python extension has selected for the folder, else
 * the folder's .venv, else python3 on PATH. As Positron does, the project's
 * environment is the session's.
 */
export async function findPythonInterpreter(folder: string | undefined): Promise<string | undefined> {
    const fromExtension = await selectedInPythonExtension(folder);
    if (fromExtension) {
        return fromExtension;
    }
    if (folder) {
        const venv = path.join(folder, '.venv', 'bin', 'python');
        if (fs.existsSync(venv)) {
            return venv;
        }
    }
    return onPath('python3') ?? onPath('python');
}

async function selectedInPythonExtension(folder: string | undefined): Promise<string | undefined> {
    const extension = vscode.extensions.getExtension<PythonExtensionApi>(PYTHON_EXTENSION);
    if (!extension) {
        return undefined;
    }
    try {
        const api = extension.isActive ? extension.exports : await extension.activate();
        const environments = api?.environments;
        if (!environments) {
            return undefined;
        }
        const active = environments.getActiveEnvironmentPath(folder ? vscode.Uri.file(folder) : undefined);
        if (!active?.path) {
            return undefined;
        }
        const resolved = await environments.resolveEnvironment(active);
        return resolved?.executable?.uri?.fsPath ?? active.path;
    } catch {
        return undefined;
    }
}

function onPath(command: string): string | undefined {
    for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
        const candidate = path.join(dir, command);
        try {
            fs.accessSync(candidate, fs.constants.X_OK);
            return candidate;
        } catch {
            // Not here.
        }
    }
    return undefined;
}

function run(python: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; output: string }> {
    return new Promise((resolve) => {
        cp.execFile(python, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
            resolve({ ok: !err, output: `${stdout}${stderr}` });
        });
    });
}

export async function hasIpykernel(python: string): Promise<boolean> {
    return (await run(python, ['-c', 'import ipykernel'], 30_000)).ok;
}

/** pip install ipykernel into that Python's environment; the error text if it fails. */
export async function installIpykernel(python: string): Promise<string | undefined> {
    const result = await run(python, ['-m', 'pip', 'install', '--disable-pip-version-check', 'ipykernel'], 600_000);
    return result.ok ? undefined : result.output.trim().split('\n').slice(-6).join('\n');
}

function shellQuote(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The shell command that starts ipykernel on the connection file. */
export function pythonKernelCommand(python: string, connectionFile: string, startupFile: string): string {
    return [
        'exec',
        shellQuote(python),
        '-m',
        'ipykernel_launcher',
        '-f',
        shellQuote(connectionFile),
        `--IPKernelApp.exec_files=${shellQuote(startupFile)}`,
    ].join(' ');
}

/**
 * Run in the kernel when it starts: loads krarkode_ipython (Variables) from moduleDir,
 * starts in the workspace folder, and announces its PID (the session manager waits for
 * it, to interrupt and stop the kernel).
 */
export function pythonStartupScript(
    sessionName: string,
    announceFile: string,
    folder: string | undefined,
    moduleDir?: string,
): string {
    const lines = [
        'def __krarkode_start():',
        '    import json, os, datetime, sys',
        ...(moduleDir
            ? [
                  '    try:',
                  `        sys.path.append(${JSON.stringify(moduleDir)})`,
                  "        get_ipython().extension_manager.load_extension('krarkode_ipython')",
                  '    except Exception as err:',
                  "        print('krarkode: no Variables for this session:', err, file=sys.stderr)",
              ]
            : []),
        ...(folder ? [`    os.chdir(${JSON.stringify(folder)})`] : []),
        `    payload = {"sessionName": ${JSON.stringify(sessionName)}, "pid": os.getpid(),`,
        '               "connectionFilePath": os.environ.get("ARK_CONNECTION_FILE", ""),',
        '               "startedAt": datetime.datetime.now(datetime.timezone.utc).isoformat()}',
        `    tmp = ${JSON.stringify(announceFile)} + ".tmp"`,
        '    with open(tmp, "w") as f:',
        '        json.dump(payload, f)',
        `    os.replace(tmp, ${JSON.stringify(announceFile)})`,
        '__krarkode_start()',
        'del __krarkode_start',
        '',
    ];
    return lines.join('\n');
}
