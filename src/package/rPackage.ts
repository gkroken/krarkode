import * as fs from 'fs';
import * as path from 'path';

/** A DESCRIPTION file's fields (Debian control format: "Field: value", continued lines indented). */
export function parseDescription(text: string): Record<string, string> {
    const fields: Record<string, string> = {};
    let last: string | undefined;
    for (const line of text.split(/\r?\n/)) {
        const m = /^([A-Za-z0-9/@._-]+):\s*(.*)$/.exec(line);
        if (m) {
            last = m[1];
            fields[last] = m[2].trim();
        } else if (last && /^\s+\S/.test(line)) {
            fields[last] += ` ${line.trim()}`;
        }
    }
    return fields;
}

export interface RPackage {
    /** The package's folder: where DESCRIPTION is. */
    root: string;
    name: string;
    /** Documentation is made by roxygen2 (RoxygenNote in DESCRIPTION). */
    roxygen: boolean;
}

/** A valid R package name: letters, digits and dots, starting with a letter, not ending in a dot. */
export function isPackageName(name: string): boolean {
    return /^[A-Za-z][A-Za-z0-9.]*[A-Za-z0-9]$/.test(name);
}

/** The package whose DESCRIPTION is in dir, if it is one (a Package field). */
export function packageAt(dir: string): RPackage | undefined {
    let text: string;
    try {
        text = fs.readFileSync(path.join(dir, 'DESCRIPTION'), 'utf8');
    } catch {
        return undefined;
    }
    const fields = parseDescription(text);
    // R's rule for a package name; the name goes into R code (library()) and paths.
    if (!fields.Package || !isPackageName(fields.Package)) {
        return undefined;
    }
    return { root: dir, name: fields.Package, roxygen: 'RoxygenNote' in fields || /roxygen/i.test(fields.Roxygen ?? '') };
}

/**
 * The package a file belongs to: the nearest folder above it, up to stop (a workspace
 * folder), with a package's DESCRIPTION.
 */
export function packageOf(file: string, stop: string): RPackage | undefined {
    let dir = path.dirname(file);
    const top = path.resolve(stop);
    for (;;) {
        const pkg = packageAt(dir);
        if (pkg) {
            return pkg;
        }
        const up = path.dirname(dir);
        if (dir === top || up === dir || !path.resolve(dir).startsWith(top)) {
            return undefined;
        }
        dir = up;
    }
}

/** An R literal for a string (a path, a package name). */
export function rString(s: string): string {
    return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** DESCRIPTION with testthat in Suggests and edition 3, as usethis::use_testthat(). */
export function withTestthat(text: string): { text: string; changed: string[] } {
    const changed: string[] = [];
    const fields = parseDescription(text);
    const end = (t: string) => (t.endsWith('\n') ? t : `${t}\n`);
    if (!/\btestthat\b/.test(`${fields.Suggests ?? ''} ${fields.Imports ?? ''} ${fields.Depends ?? ''}`)) {
        if (fields.Suggests !== undefined) {
            text = text.replace(/^Suggests:[^\n]*(?:\n[ \t]+[^\n]*)*/m, (m) => {
                const kept = m.replace(/[,\s]*$/, '');
                return /^Suggests:$/.test(kept) ? `${kept}\n    testthat (>= 3.0.0)` : `${kept},\n    testthat (>= 3.0.0)`;
            });
        } else {
            text = `${end(text)}Suggests:\n    testthat (>= 3.0.0)\n`;
        }
        changed.push('testthat in Suggests');
    }
    if (!/^Config\/testthat\/edition:/m.test(text)) {
        text = `${end(text)}Config/testthat/edition: 3\n`;
        changed.push('edition 3');
    }
    return { text, changed };
}
