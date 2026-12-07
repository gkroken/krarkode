/**
 * Finds testthat tests in an R file's text, without running R: test_that(), describe()
 * and it() calls whose description is a string literal, nested as written. A test named
 * by an expression (test_that(paste0(...), ...)) isn't listed here; the runner adds it
 * when testthat reports it.
 */

export type TestKind = 'test_that' | 'describe' | 'it';

export interface Span {
    /** 0-based line and UTF-16 column of the call's first character. */
    startLine: number;
    startCol: number;
    /** 0-based line and column just after its closing parenthesis. */
    endLine: number;
    endCol: number;
}

export interface ParsedTest {
    kind: TestKind;
    label: string;
    span: Span;
    children: ParsedTest[];
}

type Token =
    | { t: 'ident'; v: string; at: number; end: number }
    | { t: 'string'; v: string; at: number; end: number }
    | { t: 'op'; v: string; at: number; end: number };

const TEST_CALLS = new Set<string>(['test_that', 'describe', 'it']);

/** R's tokens, as far as finding calls needs: names, strings, brackets and the rest as ops. */
export function tokenize(src: string): Token[] {
    const out: Token[] = [];
    let i = 0;
    const n = src.length;
    while (i < n) {
        const c = src[i];
        if (c === '#') {
            while (i < n && src[i] !== '\n') {
                i++;
            }
            continue;
        }
        if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f') {
            i++;
            continue;
        }
        // Raw strings: r"(...)", R'[...]', r"---{...}---".
        if ((c === 'r' || c === 'R') && (src[i + 1] === '"' || src[i + 1] === "'")) {
            const quote = src[i + 1];
            let j = i + 2;
            let dashes = 0;
            while (src[j] === '-') {
                dashes++;
                j++;
            }
            const open = src[j];
            const close = open === '(' ? ')' : open === '[' ? ']' : open === '{' ? '}' : undefined;
            if (close) {
                const terminator = close + '-'.repeat(dashes) + quote;
                const stop = src.indexOf(terminator, j + 1);
                const end = stop < 0 ? n : stop + terminator.length;
                out.push({ t: 'string', v: src.slice(j + 1, stop < 0 ? n : stop), at: i, end });
                i = end;
                continue;
            }
        }
        if (c === '"' || c === "'") {
            const start = i;
            let v = '';
            i++;
            while (i < n && src[i] !== c) {
                if (src[i] === '\\' && i + 1 < n) {
                    const e = src[i + 1];
                    const simple: Record<string, string> = { n: '\n', t: '\t', r: '\r', '0': '\0', '\\': '\\', '"': '"', "'": "'", '`': '`' };
                    if (e in simple) {
                        v += simple[e];
                        i += 2;
                        continue;
                    }
                    const uni = /^[uU]\{?([0-9a-fA-F]{1,8})\}?/.exec(src.slice(i + 1, i + 12));
                    if (uni) {
                        v += String.fromCodePoint(parseInt(uni[1], 16));
                        i += 1 + uni[0].length;
                        continue;
                    }
                    v += e;
                    i += 2;
                    continue;
                }
                v += src[i];
                i++;
            }
            i = Math.min(n, i + 1);
            out.push({ t: 'string', v, at: start, end: i });
            continue;
        }
        if (c === '`') {
            const stop = src.indexOf('`', i + 1);
            const end = stop < 0 ? n : stop + 1;
            out.push({ t: 'ident', v: src.slice(i + 1, end - 1), at: i, end });
            i = end;
            continue;
        }
        if (/[A-Za-z.À-￿]/.test(c) && !(c === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
            const start = i;
            while (i < n && /[A-Za-z0-9._À-￿]/.test(src[i])) {
                i++;
            }
            out.push({ t: 'ident', v: src.slice(start, i), at: start, end: i });
            continue;
        }
        if (c === ':' && src[i + 1] === ':') {
            const three = src[i + 2] === ':';
            out.push({ t: 'op', v: three ? ':::' : '::', at: i, end: i + (three ? 3 : 2) });
            i += three ? 3 : 2;
            continue;
        }
        out.push({ t: 'op', v: c, at: i, end: i + 1 });
        i++;
    }
    return out;
}

/** The index of the bracket closing the one at open, or tokens.length if it never closes. */
function matching(tokens: Token[], open: number): number {
    const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
    const stack: string[] = [];
    for (let k = open; k < tokens.length; k++) {
        const tok = tokens[k];
        if (tok.t !== 'op') {
            continue;
        }
        if (tok.v in pairs) {
            stack.push(pairs[tok.v]);
        } else if (tok.v === ')' || tok.v === ']' || tok.v === '}') {
            // An unbalanced closer ends what's open up to it (code being typed).
            while (stack.length && stack[stack.length - 1] !== tok.v) {
                stack.pop();
            }
            stack.pop();
            if (stack.length === 0) {
                return k;
            }
        }
    }
    return tokens.length;
}

/** The description: the first argument, or the one named desc / description. */
function description(tokens: Token[], open: number, close: number): string | undefined {
    // Top-level arguments of the call: split on commas at depth 1.
    let depth = 0;
    let argStart = open + 1;
    const args: Array<[number, number]> = [];
    for (let k = open + 1; k < close; k++) {
        const tok = tokens[k];
        if (tok.t === 'op' && (tok.v === '(' || tok.v === '[' || tok.v === '{')) {
            depth++;
        } else if (tok.t === 'op' && (tok.v === ')' || tok.v === ']' || tok.v === '}')) {
            depth--;
        } else if (depth === 0 && tok.t === 'op' && tok.v === ',') {
            args.push([argStart, k]);
            argStart = k + 1;
        }
    }
    args.push([argStart, close]);
    const literal = ([a, b]: [number, number]) => (b - a === 1 && tokens[a].t === 'string' ? tokens[a].v : undefined);
    for (const [a, b] of args) {
        const name = tokens[a];
        if (b - a === 3 && name.t === 'ident' && (name.v === 'desc' || name.v === 'description') && tokens[a + 1].v === '=') {
            return literal([a + 2, b]);
        }
    }
    const first = args[0];
    if (first && first[1] - first[0] >= 2 && tokens[first[0]].t === 'ident' && tokens[first[0] + 1].v === '=') {
        return undefined; // A named first argument that isn't desc: nothing to go on.
    }
    return first ? literal(first) : undefined;
}

function lineStarts(src: string): number[] {
    const starts = [0];
    for (let i = 0; i < src.length; i++) {
        if (src[i] === '\n') {
            starts.push(i + 1);
        }
    }
    return starts;
}

function position(starts: number[], offset: number): [number, number] {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= offset) {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    return [lo, offset - starts[lo]];
}

/**
 * The file's tests. test_that() and describe() are found anywhere outside another
 * test's block; it() only inside a describe(), as testthat runs it. A test_that() or
 * describe() inside a describe() is its child.
 */
export function parseTests(src: string): ParsedTest[] {
    const tokens = tokenize(src);
    const starts = lineStarts(src);
    const spanOf = (from: number, to: number): Span => {
        const [startLine, startCol] = position(starts, tokens[from].at);
        const endTok = tokens[Math.min(to, tokens.length - 1)];
        const [endLine, endCol] = position(starts, to < tokens.length ? endTok.end : src.length);
        return { startLine, startCol, endLine, endCol };
    };

    const walk = (from: number, to: number, inDescribe: boolean): ParsedTest[] => {
        const found: ParsedTest[] = [];
        let k = from;
        while (k < to) {
            const tok = tokens[k];
            const next = tokens[k + 1];
            const prev = tokens[k - 1];
            const qualified = prev?.t === 'op' && (prev.v === '::' || prev.v === ':::');
            const ns = qualified ? tokens[k - 2] : undefined;
            const isCall =
                tok.t === 'ident' &&
                TEST_CALLS.has(tok.v) &&
                next?.t === 'op' &&
                next.v === '(' &&
                (!qualified || (ns?.t === 'ident' && ns.v === 'testthat')) &&
                !(prev?.t === 'op' && (prev.v === '$' || prev.v === '@')) &&
                (tok.v !== 'it' || inDescribe);
            if (!isCall) {
                k++;
                continue;
            }
            const close = matching(tokens, k + 1);
            const label = description(tokens, k + 1, close);
            const callStart = qualified ? k - 2 : k;
            if (label !== undefined) {
                const kind = tok.v as TestKind;
                found.push({
                    kind,
                    label,
                    span: spanOf(callStart, close),
                    children: kind === 'describe' ? walk(k + 2, close, true) : [],
                });
            }
            k = close + 1;
        }
        return found;
    };
    return walk(0, tokens.length, false);
}

/**
 * testthat's name for a test nested in describe() blocks: the labels joined by " / ",
 * as its reporter calls it (testthat 3.3).
 */
export function testPath(labels: string[]): string {
    return labels.join(' / ');
}
