/**
 * Reads R CMD check's 00check.log into problems for the Problems view: each check that
 * ended in NOTE, WARNING or ERROR, with the file and line it names, if any.
 */

export type Severity = 'error' | 'warning' | 'note';

export interface CheckProblem {
    severity: Severity;
    /** "checking R code for possible problems" */
    check: string;
    /** The lines R CMD check printed under it. */
    details: string;
    /** Where it points: a path as written (relative to the package or a subfolder) and line. */
    file?: string;
    line?: number;
    /** A function the note is about ("f: no visible binding ..."), to find its definition. */
    func?: string;
}

const HEADER = /^\* (checking .*?|installing .*?|loading .*?|re-building .*?)\s*\.\.\.\s*(?:\[[^\]]*\]\s*)?(NOTE|WARNING|ERROR)\s*$/;
const LOCATION =
    /(?:^|[\s(‘'"`])((?:[\w.-]+\/)*[\w.-]+\.(?:R|r|Rd|Rmd|rmd|qmd|c|cc|cpp|h|hpp|f|f90))(?::(\d+))?(?=[\s:)’'"`,]|$)/;

export function parseCheckLog(log: string): CheckProblem[] {
    const lines = log.split(/\r?\n/);
    const problems: CheckProblem[] = [];
    for (let i = 0; i < lines.length; i++) {
        const m = HEADER.exec(lines[i]);
        if (!m) {
            continue;
        }
        const body: string[] = [];
        let j = i + 1;
        while (j < lines.length && !/^\* /.test(lines[j]) && !/^Status: /.test(lines[j])) {
            body.push(lines[j]);
            j++;
        }
        while (body.length && body[body.length - 1].trim() === '') {
            body.pop();
        }
        const severity = m[2].toLowerCase() as Severity;
        const details = body.join('\n');
        const problem: CheckProblem = { severity, check: m[1], details };
        // A file with a line beats one without ("Running 'testthat.R'" then "test-x.R:8").
        for (const line of body) {
            const loc = LOCATION.exec(line);
            if (!loc || /^\s*Running (examples|the tests) in/.test(line)) {
                continue;
            }
            if (problem.file === undefined || (problem.line === undefined && loc[2])) {
                problem.file = loc[1];
                problem.line = loc[2] ? Number(loc[2]) : undefined;
            }
            if (problem.line !== undefined) {
                break;
            }
        }
        const fn = /^\s*([.\w]+): no visible (?:binding|global function)/m.exec(details);
        if (fn) {
            problem.func = fn[1];
        }
        problems.push(problem);
        i = j - 1;
    }
    return problems;
}

/** "Status: 1 WARNING, 2 NOTEs" or "Status: OK", from the end of the log. */
export function checkStatus(log: string): string | undefined {
    const m = /^Status: (.*)$/m.exec(log);
    return m?.[1].trim();
}

/** The line (0-based) defining an R function in a file's text, as name <- function. */
export function definitionLine(text: string, func: string): number | undefined {
    const name = func.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`^\\s*\`?${name}\`?\\s*(<-|=|<<-)\\s*function\\b`);
    const lines = text.split(/\r?\n/);
    const at = lines.findIndex((l) => re.test(l));
    return at < 0 ? undefined : at;
}
