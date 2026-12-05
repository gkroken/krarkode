// A small R tokenizer for the console's input: enough to colour code as the editor
// does (keywords, strings, numbers, comments, operators, function calls).

import { isIncompletePython, tokenizePython } from './pyHighlight';

export type ConsoleLanguage = 'r' | 'python';

export type TokenKind = 'keyword' | 'constant' | 'string' | 'number' | 'comment' | 'operator' | 'function' | 'text';

export interface Token {
    kind: TokenKind;
    text: string;
}

const KEYWORDS = new Set(['if', 'else', 'for', 'while', 'repeat', 'function', 'return', 'next', 'break', 'in']);
const CONSTANTS = new Set([
    'TRUE',
    'FALSE',
    'T',
    'F',
    'NULL',
    'NA',
    'NA_integer_',
    'NA_real_',
    'NA_character_',
    'NA_complex_',
    'Inf',
    'NaN',
]);

const RULES: Array<[TokenKind | 'ident', RegExp]> = [
    ['comment', /#[^\n]*/y],
    // raw strings: r"(...)", R'[...]', r"---{...}---"
    ['string', /[rR](["'])(-*)([([{])[\s\S]*?(?:[)\]}]\2\1|$)/y],
    ['string', /"(?:[^"\\]|\\[\s\S])*(?:"|$)/y],
    ['string', /'(?:[^'\\]|\\[\s\S])*(?:'|$)/y],
    ['ident', /`(?:[^`\\]|\\[\s\S])*(?:`|$)/y],
    ['number', /(?:0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)[iL]?/y],
    ['ident', /(?:[A-Za-z]|\.(?![0-9]))[\w.]*/y],
    ['operator', /%[^%\n]*%|<<-|->>|<-|->|\|>|\|\||&&|==|!=|<=|>=|::{1,2}|[-+*/^<>=!&|~?$@:]/y],
];

export function tokenize(code: string, language: ConsoleLanguage = 'r'): Token[] {
    if (language === 'python') {
        return tokenizePython(code);
    }
    const tokens: Token[] = [];
    let pos = 0;
    const push = (kind: TokenKind, text: string) => {
        const prev = tokens[tokens.length - 1];
        if (prev && prev.kind === kind && kind === 'text') {
            prev.text += text;
        } else {
            tokens.push({ kind, text });
        }
    };
    outer: while (pos < code.length) {
        for (const [kind, re] of RULES) {
            re.lastIndex = pos;
            const m = re.exec(code);
            if (m && m[0].length > 0) {
                const text = m[0];
                pos += text.length;
                if (kind === 'ident') {
                    if (KEYWORDS.has(text)) {
                        push('keyword', text);
                    } else if (CONSTANTS.has(text)) {
                        push('constant', text);
                    } else if (/^\s*\(/.test(code.slice(pos))) {
                        push('function', text);
                    } else {
                        push('text', text);
                    }
                } else {
                    push(kind, text);
                }
                continue outer;
            }
        }
        push('text', code[pos]);
        pos += 1;
    }
    return tokens;
}

const OPEN = new Set(['(', '[', '{']);
const CLOSE = new Set([')', ']', '}']);

/**
 * Whether R would wait for more lines after `code`: an unclosed bracket or string,
 * or a trailing binary operator. Decided here, at once, so Enter never waits on the
 * kernel and typing ahead can't land on the wrong line. Anything else is run, and
 * R reports a syntax error as it would in a terminal.
 */
export function isIncomplete(code: string, language: ConsoleLanguage = 'r'): boolean {
    if (language === 'python') {
        return isIncompletePython(code);
    }
    const tokens = tokenize(code);
    let depth = 0;
    let last: Token | undefined;
    for (const token of tokens) {
        if (token.kind === 'string' && !isClosedString(token.text)) {
            return true;
        }
        if (token.kind === 'text') {
            for (const ch of token.text) {
                if (OPEN.has(ch)) {
                    depth++;
                } else if (CLOSE.has(ch)) {
                    depth--;
                }
            }
        }
        if (token.kind !== 'comment' && token.text.trim() !== '') {
            last = token;
        }
    }
    if (depth > 0) {
        return true;
    }
    if (last?.kind === 'operator') {
        return last.text !== '?' && last.text !== '!';
    }
    return last?.kind === 'keyword' && last.text === 'else';
}

function isClosedString(text: string): boolean {
    const raw = /^[rR](["'])(-*)([([{])/.exec(text);
    if (raw) {
        const close = { '(': ')', '[': ']', '{': '}' }[raw[3] as '(' | '[' | '{'];
        return text.length > raw[0].length && text.endsWith(close + raw[2] + raw[1]);
    }
    const q = text[0];
    if (text.length < 2 || !text.endsWith(q)) {
        return false;
    }
    // an escaped closing quote doesn't close it
    let backslashes = 0;
    for (let i = text.length - 2; i >= 0 && text[i] === '\\'; i--) {
        backslashes++;
    }
    return backslashes % 2 === 0;
}
