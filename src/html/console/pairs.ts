// Auto-closing pairs in the Console's input, as RStudio's and Positron's consoles do
// (and VS Code's editor): typing an opening bracket or a quote adds its closing one,
// typing that closing one again steps over it, Backspace between an empty pair removes
// both, and a bracket or quote typed over a selection wraps it. Follows VS Code's own
// settings for it (editor.autoClosingBrackets, autoClosingQuotes, autoSurround,
// autoClosingDelete), read for the Console's language.

export type AutoClose = 'always' | 'languageDefined' | 'beforeWhitespace' | 'never';

export interface PairSettings {
    brackets: AutoClose;
    quotes: AutoClose;
    surround: 'languageDefined' | 'quotes' | 'brackets' | 'never';
    deletePair: 'always' | 'auto' | 'never';
}

export const defaultPairSettings: PairSettings = {
    brackets: 'languageDefined',
    quotes: 'languageDefined',
    surround: 'languageDefined',
    deletePair: 'auto',
};

/** The input after a key: its text and the selection. */
export interface PairEdit {
    code: string;
    start: number;
    end: number;
}

const BRACKETS: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
const CLOSERS = new Set([')', ']', '}']);

function quotesFor(language: string): string[] {
    // R quotes names with backticks; in Python a backtick is no quote.
    return language === 'python' ? ['"', "'"] : ['"', "'", '`'];
}

/** Whether a pair may be added before next (the character after the cursor). */
function closesBefore(next: string | undefined, mode: AutoClose): boolean {
    if (next === undefined || /\s/.test(next)) {
        return true;
    }
    // VS Code's default autoCloseBefore set, as languageDefined uses it.
    return mode !== 'beforeWhitespace' && ';:.,=}])>'.includes(next);
}

/** Whether the cursor is inside a string or a comment on its line (a quote typed there closes or is text). */
function inStringOrComment(line: string, language: string): boolean {
    let quote: string | undefined;
    for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (quote) {
            if (c === '\\') {
                i++;
            } else if (c === quote) {
                quote = undefined;
            }
        } else if (c === '#') {
            return true;
        } else if (quotesFor(language).includes(c)) {
            quote = c;
        }
    }
    return quote !== undefined;
}

/**
 * What typing key does to the input, or undefined to let the textarea take the key as
 * usual. start and end are the selection.
 */
export function typePair(
    code: string,
    start: number,
    end: number,
    key: string,
    language: string,
    settings: PairSettings = defaultPairSettings,
): PairEdit | undefined {
    const isQuote = quotesFor(language).includes(key);
    const close = BRACKETS[key] ?? (isQuote ? key : undefined);
    const mode = isQuote ? settings.quotes : settings.brackets;

    // A selection: wrap it.
    if (start !== end) {
        if (!close) {
            return undefined;
        }
        const surround =
            settings.surround === 'languageDefined' ||
            (settings.surround === 'quotes' && isQuote) ||
            (settings.surround === 'brackets' && !isQuote);
        if (!surround) {
            return undefined;
        }
        return {
            code: code.slice(0, start) + key + code.slice(start, end) + close + code.slice(end),
            start: start + 1,
            end: end + 1,
        };
    }

    // The closing character that is already there: step over it.
    const next = code[start];
    if ((CLOSERS.has(key) && settings.brackets !== 'never') || (isQuote && mode !== 'never')) {
        if (next === key && (CLOSERS.has(key) || isQuote)) {
            return { code, start: start + 1, end: start + 1 };
        }
    }

    if (!close || mode === 'never' || !closesBefore(next, mode)) {
        return undefined;
    }
    const before = code.slice(0, start);
    const line = before.slice(before.lastIndexOf('\n') + 1);
    if (isQuote) {
        // Not after a letter or digit (it's, x'), and not where the quote ends a string
        // or sits in a comment.
        if (/[\p{L}\p{N}_.]$/u.test(line) || inStringOrComment(line, language)) {
            return undefined;
        }
    } else if (inStringOrComment(line, language)) {
        return undefined;
    }
    return { code: before + key + close + code.slice(start), start: start + 1, end: start + 1 };
}

/** Backspace between an empty pair removes both, or undefined. */
export function deletePair(
    code: string,
    start: number,
    end: number,
    language: string,
    settings: PairSettings = defaultPairSettings,
): PairEdit | undefined {
    if (start !== end || start === 0 || settings.deletePair === 'never') {
        return undefined;
    }
    const open = code[start - 1];
    const close = BRACKETS[open] ?? (quotesFor(language).includes(open) ? open : undefined);
    if (!close || code[start] !== close) {
        return undefined;
    }
    const mode = BRACKETS[open] ? settings.brackets : settings.quotes;
    if (mode === 'never') {
        return undefined;
    }
    return { code: code.slice(0, start - 1) + code.slice(start + 1), start: start - 1, end: start - 1 };
}
