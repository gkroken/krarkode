// ANSI SGR escapes (colours, bold, ...) in R's output → styled segments. Other
// escapes (cursor moves, titles) are dropped; \r rewrites the current line, as a
// terminal would (progress bars).

export interface Style {
    /** 0-15: the terminal theme's ANSI colours; or a CSS colour. */
    fg?: number | string;
    bg?: number | string;
    bold?: boolean;
    dim?: boolean;
    italic?: boolean;
    underline?: boolean;
    inverse?: boolean;
}

export interface Segment {
    text: string;
    style: Style;
}

function color256(n: number): number | string {
    if (n < 16) {
        return n;
    }
    if (n < 232) {
        const i = n - 16;
        const level = (v: number) => (v === 0 ? 0 : 55 + v * 40);
        return `rgb(${level(Math.floor(i / 36))}, ${level(Math.floor(i / 6) % 6)}, ${level(i % 6)})`;
    }
    const g = 8 + (n - 232) * 10;
    return `rgb(${g}, ${g}, ${g})`;
}

/** Applies one SGR parameter list to a style (returns a new style). */
export function applySgr(style: Style, params: number[]): Style {
    const s: Style = { ...style };
    if (params.length === 0) {
        params = [0];
    }
    for (let i = 0; i < params.length; i++) {
        const p = params[i];
        if (p === 0) {
            for (const key of Object.keys(s) as (keyof Style)[]) {
                delete s[key];
            }
        } else if (p === 1) {
            s.bold = true;
        } else if (p === 2) {
            s.dim = true;
        } else if (p === 3) {
            s.italic = true;
        } else if (p === 4) {
            s.underline = true;
        } else if (p === 7) {
            s.inverse = true;
        } else if (p === 22) {
            delete s.bold;
            delete s.dim;
        } else if (p === 23) {
            delete s.italic;
        } else if (p === 24) {
            delete s.underline;
        } else if (p === 27) {
            delete s.inverse;
        } else if (p >= 30 && p <= 37) {
            s.fg = p - 30;
        } else if (p === 39) {
            delete s.fg;
        } else if (p >= 40 && p <= 47) {
            s.bg = p - 40;
        } else if (p === 49) {
            delete s.bg;
        } else if (p >= 90 && p <= 97) {
            s.fg = p - 90 + 8;
        } else if (p >= 100 && p <= 107) {
            s.bg = p - 100 + 8;
        } else if (p === 38 || p === 48) {
            const key = p === 38 ? 'fg' : 'bg';
            if (params[i + 1] === 5 && params[i + 2] !== undefined) {
                s[key] = color256(params[i + 2]);
                i += 2;
            } else if (params[i + 1] === 2 && params[i + 4] !== undefined) {
                s[key] = `rgb(${params[i + 2]}, ${params[i + 3]}, ${params[i + 4]})`;
                i += 4;
            }
        }
    }
    return s;
}

// eslint-disable-next-line no-control-regex -- matching escapes is the point
const ESCAPE = /\x1b(?:\[([0-9;?]*)([A-Za-z])|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

/** Splits text with ANSI escapes into styled segments. */
export function parseAnsi(input: string, start: Style = {}): { segments: Segment[]; end: Style } {
    const text = applyCarriageReturns(input);
    const segments: Segment[] = [];
    let style = start;
    let last = 0;
    const push = (chunk: string) => {
        if (!chunk) {
            return;
        }
        const prev = segments[segments.length - 1];
        if (prev && sameStyle(prev.style, style)) {
            prev.text += chunk;
        } else {
            segments.push({ text: chunk, style });
        }
    };
    ESCAPE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = ESCAPE.exec(text))) {
        push(text.slice(last, m.index));
        last = m.index + m[0].length;
        if (m[2] === 'm') {
            const params = (m[1] ?? '')
                .split(';')
                .filter((p) => p !== '' && !p.startsWith('?'))
                .map(Number);
            style = applySgr(style, params);
        }
    }
    push(text.slice(last));
    return { segments, end: style };
}

function sameStyle(a: Style, b: Style): boolean {
    const ka = Object.keys(a) as (keyof Style)[];
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => a[k] === b[k]);
}

/**
 * "50%\r100%" → "100%": on each line, text after a \r overwrites from the line's
 * start, as on a terminal. A \r\n is a plain newline.
 */
export function applyCarriageReturns(text: string): string {
    if (!text.includes('\r')) {
        return text;
    }
    return text
        .replace(/\r\n/g, '\n')
        .split('\n')
        .map((line) => {
            if (!line.includes('\r')) {
                return line;
            }
            let result = '';
            for (const part of line.split('\r')) {
                result = part + result.slice(part.length);
            }
            return result;
        })
        .join('\n');
}

/** CSS for a style; ANSI colours use the terminal theme's variables. */
export function styleCss(style: Style): string {
    const color = (c: number | string) =>
        typeof c === 'number' ? `var(--vscode-terminal-ansi${ANSI_NAMES[c]})` : c;
    let fg = style.fg;
    let bg = style.bg;
    if (style.inverse) {
        [fg, bg] = [bg ?? 'var(--console-bg)', fg ?? 'var(--console-fg)'];
    }
    const css: string[] = [];
    if (fg !== undefined) {
        css.push(`color: ${color(fg)}`);
    }
    if (bg !== undefined) {
        css.push(`background-color: ${color(bg)}`);
    }
    if (style.bold) {
        css.push('font-weight: bold');
    }
    if (style.dim) {
        css.push('opacity: 0.7');
    }
    if (style.italic) {
        css.push('font-style: italic');
    }
    if (style.underline) {
        css.push('text-decoration: underline');
    }
    return css.join('; ');
}

const ANSI_NAMES = [
    'Black',
    'Red',
    'Green',
    'Yellow',
    'Blue',
    'Magenta',
    'Cyan',
    'White',
    'BrightBlack',
    'BrightRed',
    'BrightGreen',
    'BrightYellow',
    'BrightBlue',
    'BrightMagenta',
    'BrightCyan',
    'BrightWhite',
];
