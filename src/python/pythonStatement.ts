// The Python statement at the cursor, for running code from the editor as Positron does:
// Ctrl+Enter on a line runs that line, or the whole statement it starts: an unclosed
// bracket or triple-quoted string, a trailing backslash, decorators with their
// function, and a block (def, class, if/elif/else, for, try/except, with) with its body.

/** Whether code ends inside brackets, a triple-quoted string, or after a backslash. */
export function continues(code: string): boolean {
    let depth = 0;
    let i = 0;
    while (i < code.length) {
        const c = code[i];
        if (c === '#') {
            const end = code.indexOf('\n', i);
            i = end < 0 ? code.length : end;
            continue;
        }
        if (c === '"' || c === "'") {
            const triple = code.startsWith(c.repeat(3), i);
            const delimiter = triple ? c.repeat(3) : c;
            let j = i + delimiter.length;
            let closed = false;
            while (j < code.length) {
                if (code[j] === '\\') {
                    j += 2;
                    continue;
                }
                if (!triple && code[j] === '\n') {
                    break;
                }
                if (code.startsWith(delimiter, j)) {
                    j += delimiter.length;
                    closed = true;
                    break;
                }
                j++;
            }
            if (!closed && triple) {
                return true;
            }
            i = j;
            continue;
        }
        if ('([{'.includes(c)) {
            depth++;
        } else if (')]}'.includes(c)) {
            depth = Math.max(0, depth - 1);
        }
        i++;
    }
    return depth > 0 || /\\[ \t]*$/.test(code);
}

const blank = (line: string) => line.trim() === '' || /^\s*#/.test(line);
const indentOf = (line: string) => (/^[ \t]*/.exec(line)?.[0] ?? '').length;
const CLAUSE = /^\s*(elif\b|else\s*:|except\b|finally\s*:)/;

/** The last line of the logical line starting at `start` (its brackets closed). */
function logicalEnd(lines: string[], start: number): number {
    let end = start;
    while (end < lines.length - 1 && continues(lines.slice(start, end + 1).join('\n'))) {
        end++;
    }
    return end;
}

function opensBlock(lines: string[], start: number, end: number): boolean {
    return /:\s*(#.*)?$/.test(lines.slice(start, end + 1).join('\n'));
}

/**
 * The statement at `line` (0-based) as its first and last lines, or undefined if
 * there's only blank lines and comments from there on. Blank lines are skipped
 * forwards, as a run-and-advance would.
 */
export function pythonStatementAt(lines: string[], line: number): { start: number; end: number } | undefined {
    let start = line;
    while (start < lines.length && blank(lines[start])) {
        start++;
    }
    if (start >= lines.length) {
        return undefined;
    }
    // On an else/elif/except/finally: the whole statement, from its header, as
    // Positron runs it (the clause alone is a SyntaxError).
    if (CLAUSE.test(lines[start])) {
        const clauseIndent = indentOf(lines[start]);
        for (let i = start - 1; i >= 0; i--) {
            if (blank(lines[i]) || indentOf(lines[i]) > clauseIndent) {
                continue;
            }
            if (indentOf(lines[i]) < clauseIndent) {
                break;
            }
            if (!CLAUSE.test(lines[i])) {
                start = i;
                break;
            }
        }
    }
    let end = logicalEnd(lines, start);
    // Decorators: on to the def or class they decorate.
    while (/^\s*@/.test(lines[start]) && end + 1 < lines.length && /^\s*@/.test(lines[end]) && !opensBlock(lines, start, end)) {
        let next = end + 1;
        while (next < lines.length && blank(lines[next])) {
            next++;
        }
        if (next >= lines.length) {
            break;
        }
        end = logicalEnd(lines, next);
    }
    // A block: its body (lines indented deeper), then its elif/else/except/finally.
    const base = indentOf(lines[start]);
    let headerEnd = end;
    while (opensBlock(lines, start, headerEnd)) {
        let last = headerEnd;
        let i = headerEnd + 1;
        while (i < lines.length && (blank(lines[i]) || indentOf(lines[i]) > base)) {
            if (!blank(lines[i])) {
                i = logicalEnd(lines, i);
                last = i;
            }
            i++;
        }
        end = last;
        if (i < lines.length && indentOf(lines[i]) === base && CLAUSE.test(lines[i])) {
            headerEnd = logicalEnd(lines, i);
            end = headerEnd;
            continue;
        }
        break;
    }
    return { start, end };
}

/** The first line after `end` that isn't blank or a comment (lines.length if none). */
export function nextStatementLine(lines: string[], end: number): number {
    let next = end + 1;
    while (next < lines.length && blank(lines[next])) {
        next++;
    }
    return next;
}

/** Removes the indent all non-blank lines share, so a line from inside a block runs. */
export function dedent(code: string): string {
    const lines = code.split('\n');
    const indents = lines.filter((l) => l.trim() !== '').map(indentOf);
    const common = indents.length ? Math.min(...indents) : 0;
    return lines.map((l) => (l.trim() === '' ? '' : l.slice(common))).join('\n');
}
