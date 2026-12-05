import { describe, expect, test } from 'vitest';
import { continues, nextStatementLine, pythonStatementAt } from '../pythonStatement';

const src = (text: string) => text.split('\n');
const at = (text: string, line: number) => {
    const lines = src(text);
    const range = pythonStatementAt(lines, line);
    return range && lines.slice(range.start, range.end + 1).join('\n');
};

describe('the Python statement at the cursor', () => {
    test('a simple line', () => {
        expect(at('x = 1\ny = 2', 1)).toBe('y = 2');
    });

    test('open brackets and triple quotes go on', () => {
        expect(at('df = pd.DataFrame({\n    "a": [1, 2],\n})\nprint(df)', 0)).toBe('df = pd.DataFrame({\n    "a": [1, 2],\n})');
        expect(at('s = """one\ntwo"""\nx = 1', 0)).toBe('s = """one\ntwo"""');
        expect(at('total = 1 + \\\n    2\nx', 0)).toBe('total = 1 + \\\n    2');
        expect(at('s = "(" ; t = 1\nx', 0)).toBe('s = "(" ; t = 1');
    });

    test('a block with its body, blank lines inside, not the next statement', () => {
        const code = 'def f(x):\n    y = x + 1\n\n    return y\n\nprint(f(1))';
        expect(at(code, 0)).toBe('def f(x):\n    y = x + 1\n\n    return y');
    });

    test('if/elif/else and try/except/finally go together', () => {
        expect(at('if a:\n    b()\nelif c:\n    d()\nelse:\n    e()\nf()', 0)).toBe('if a:\n    b()\nelif c:\n    d()\nelse:\n    e()');
        expect(at('try:\n    a()\nexcept ValueError:\n    b()\nfinally:\n    c()\nd()', 0)).toBe(
            'try:\n    a()\nexcept ValueError:\n    b()\nfinally:\n    c()',
        );
    });

    test('on an else/elif/except/finally line, the whole statement from its header runs', () => {
        const code = 'x = 0\nif a:\n    b()\nelif c:\n    d()\nelse:\n    e()\nf()';
        const whole = 'if a:\n    b()\nelif c:\n    d()\nelse:\n    e()';
        expect(at(code, 3)).toBe(whole);
        expect(at(code, 5)).toBe(whole);
        expect(at('try:\n    a()\nexcept E:\n    b()\nfinally:\n    c()', 4)).toBe('try:\n    a()\nexcept E:\n    b()\nfinally:\n    c()');
        expect(at('for i in x:\n    if i:\n        a()\n    else:\n        b()', 3)).toBe('    if i:\n        a()\n    else:\n        b()');
    });

    test('decorators come with their function', () => {
        expect(at('@a\n@b(1)\ndef f():\n    pass\nx', 0)).toBe('@a\n@b(1)\ndef f():\n    pass');
    });

    test('a line inside a block runs on its own', () => {
        expect(at('for i in range(3):\n    print(i)\n    print(i * 2)', 1)).toBe('    print(i)');
    });

    test('a multi-line block header', () => {
        expect(at('def f(\n    a,\n    b,\n):\n    return a\nx', 0)).toBe('def f(\n    a,\n    b,\n):\n    return a');
    });

    test('blank lines and comments are skipped forwards', () => {
        expect(at('x = 1\n\n# note\ny = 2', 1)).toBe('y = 2');
        expect(pythonStatementAt(src('x = 1\n\n# end'), 1)).toBeUndefined();
    });

    test('the cursor moves to the next statement', () => {
        expect(nextStatementLine(src('a\n\n# c\nb'), 0)).toBe(3);
        expect(nextStatementLine(src('a'), 0)).toBe(1);
    });

    test('continues', () => {
        expect(continues('f(')).toBe(true);
        expect(continues('f(")")')).toBe(false);
        expect(continues('x = 1  # (')).toBe(false);
    });
});

test('dedent', async () => {
    const { dedent } = await import('../pythonStatement');
    expect(dedent('    print(i)\n        x\n\n    y')).toBe('print(i)\n    x\n\ny');
});
