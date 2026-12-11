import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { expect } from "vitest";

function lint(
    rule: string,
    source: string,
    options: unknown[] = [],
    filename = "fixture.test.ts",
) {
    const dir = mkdtempSync(join(tmpdir(), "dusk-oxlint-"));
    try {
        const file = join(dir, filename);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, source);
        writeFileSync(
            join(dir, ".oxlintrc.json"),
            JSON.stringify({
                jsPlugins: [
                    {
                        name: "dusk",
                        specifier: resolve(import.meta.dirname, "index.ts"),
                    },
                ],
                rules: { [rule]: ["error", ...options] },
            }),
        );
        const result = spawnSync(
            process.execPath,
            [
                resolve(import.meta.dirname, "../node_modules/oxlint/bin/oxlint"),
                "--config",
                join(dir, ".oxlintrc.json"),
                file,
            ],
            { cwd: dir, encoding: "utf8" },
        );
        return { status: result.status, output: result.stdout + result.stderr };
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}
export function expectLint(
    rule: string,
    source: string,
    failing: boolean,
    options: unknown[] = [],
    filename?: string,
) {
    const result = lint(`dusk/${rule}`, source, options, filename);
    expect(result.status, result.output).toBe(failing ? 1 : 0);
    if (failing) expect(result.output).toContain(`dusk(${rule})`);
}
