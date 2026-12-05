// Python for the Console's input: highlighting tokens, and whether Enter should run
// the input or start a new line (as IPython decides: open brackets or strings, a
// trailing backslash, or a block opened with ":" that hasn't ended with an empty line).

import type { Token, TokenKind } from './highlight';

const KEYWORDS = new Set([
    'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif', 'else',
    'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'match', 'case',
    'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield',
]);
const CONSTANTS = new Set(['True', 'False', 'None', 'self', 'Ellipsis', 'NotImplemented']);

/** The end of a string starting at i (after its prefix), or code.length if unclosed. */
function stringEnd(code: string, i: number): { end: number; closed: boolean } {
    const quote = code[i];
    const triple = code.startsWith(quote.repeat(3), i);
    const delimiter = triple ? quote.repeat(3) : quote;
    let j = i + delimiter.length;
    while (j < code.length) {
        if (code[j] === '\\') {
            j += 2;
            continue;
        }
        if (!triple && code[j] === '\n') {
            return { end: j, closed: false };
        }
        if (code.startsWith(delimiter, j)) {
            return { end: j + delimiter.length, closed: true };
        }
        j++;
    }
    return { end: code.length, closed: false };
}

export function tokenizePython(code: string): Token[] {
    const tokens: Token[] = [];
    const push = (kind: TokenKind, text: string) => {
        const last = tokens[tokens.length - 1];
        if (kind === 'text' && last?.kind === 'text') {
            last.text += text;
        } else {
            tokens.push({ kind, text });
        }
    };
    let i = 0;
    while (i < code.length) {
        const rest = code.slice(i);
        const c = code[i];
        if (c === '#') {
            const end = code.indexOf('\n', i);
            const stop = end < 0 ? code.length : end;
            push('comment', code.slice(i, stop));
            i = stop;
            continue;
        }
        const prefixed = /^([rRbBuUfF]{1,2})?(['"])/.exec(rest);
        if (prefixed) {
            const start = i + (prefixed[1]?.length ?? 0);
            const { end } = stringEnd(code, start);
            push('string', code.slice(i, end));
            i = end;
            continue;
        }
        const number = /^(0[xXoObB][0-9a-fA-F_]+|(\d[\d_]*\.?[\d_]*|\.\d[\d_]*)([eE][+-]?\d+)?j?)/.exec(rest);
        if (number && !/[A-Za-z_]/.test(code[i - 1] ?? '')) {
            push('number', number[0]);
            i += number[0].length;
            continue;
        }
        const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest);
        if (word) {
            const w = word[0];
            const after = code.slice(i + w.length);
            const kind: TokenKind = KEYWORDS.has(w)
                ? 'keyword'
                : CONSTANTS.has(w)
                  ? 'constant'
                  : /^\s*\(/.test(after)
                    ? 'function'
                    : 'text';
            push(kind, w);
            i += w.length;
            continue;
        }
        const operator = /^(\*\*=?|\/\/=?|<<=?|>>=?|->|:=|[-+*/%&|^~<>!=]=?|@)/.exec(rest);
        if (operator) {
            push('operator', operator[0]);
            i += operator[0].length;
            continue;
        }
        push('text', c);
        i++;
    }
    return tokens;
}

/** Whether Enter at the end should start a new line rather than run the code. */
export function isIncompletePython(code: string): boolean {
    let depth = 0;
    let i = 0;
    let lastSignificant = '';
    let opensBlock = false;
    let lineStart = true;
    while (i < code.length) {
        const c = code[i];
        if (c === '#') {
            const end = code.indexOf('\n', i);
            i = end < 0 ? code.length : end;
            continue;
        }
        const prefixed = /^([rRbBuUfF]{1,2})?(['"])/.exec(code.slice(i));
        if (prefixed && !/[A-Za-z0-9_]/.test(code[i - 1] ?? '')) {
            const { end, closed } = stringEnd(code, i + (prefixed[1]?.length ?? 0));
            if (!closed) {
                // An unclosed triple-quoted string goes on; a single-quoted one is an error.
                const start = i + (prefixed[1]?.length ?? 0);
                return code.startsWith(code[start].repeat(3), start);
            }
            lastSignificant = 'string';
            i = end;
            lineStart = false;
            continue;
        }
        if ('([{'.includes(c)) {
            depth++;
        } else if (')]}'.includes(c)) {
            depth = Math.max(0, depth - 1);
        }
        if (c === '\n') {
            if (depth === 0 && lastSignificant === ':') {
                opensBlock = true;
            }
            lineStart = true;
        } else if (!/\s/.test(c)) {
            lastSignificant = c;
            lineStart = false;
        }
        i++;
    }
    if (depth > 0) {
        return true;
    }
    const trimmed = code.replace(/[ \t]+$/g, '');
    if (trimmed.endsWith('\\')) {
        return true;
    }
    if (lastSignificant === ':' || /^\s*@/m.test(code.split('\n').pop() ?? '')) {
        return true;
    }
    // In a block: it ends with an empty line, as in IPython.
    if (opensBlock) {
        const lastLine = code.split('\n').pop() ?? '';
        return lastLine.trim() !== '';
    }
    return false;
}

/** The indent for a new line after `line`: one level more after a ":". */
export function pythonIndentAfter(line: string): string {
    const indent = /^\s*/.exec(line)?.[0] ?? '';
    const code = line.replace(/#.*$/, '').trimEnd();
    return code.endsWith(':') || /[([{]$/.test(code) ? indent + '    ' : indent;
}
