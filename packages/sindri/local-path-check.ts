import { join } from "node:path";

import { Effect, FileSystem } from "effect";

import { runCommand } from "./command.ts";
import type { Diagnostic } from "./config.ts";
import { branchBase } from "./file-selection.ts";
import { hasLocalPath, localPathMessage } from "./local-path.ts";

export const checkLocalPaths = Effect.fnUntraced(function* (
    root: string,
    options: { changed: boolean; staged: boolean; base?: string },
    working: { files: string[]; untracked: string[] },
    exceptions: readonly string[] = [],
) {
    const findings: Diagnostic[] = [];
    function check(file: string, line: number, text: string) {
        if (hasLocalPath(text) && !exceptions.includes(file))
            findings.push({
                tool: "sindri",
                rule: "local-path",
                file,
                line,
                message: localPathMessage,
            });
    }
    const fs = yield* FileSystem.FileSystem;
    const untracked = new Set(working.untracked);
    if (!options.staged) {
        const initial =
            !options.changed &&
            (yield* runCommand(
                "git",
                ["rev-parse", "--verify", "--quiet", "HEAD"],
                { cwd: root },
            )).code === 1;
        // Before the first commit every working line is new, even in indexed files.
        for (const path of working.files) {
            if (!initial && !untracked.has(path)) continue;
            const text = yield* fs.readFileString(join(root, path));
            if (!text.includes("\0"))
                text.split("\n").forEach((row, index) =>
                    check(path, index + 1, row),
                );
        }
        if (initial) return findings;
    }
    const base = options.staged
        ? ["--cached"]
        : [
              "--end-of-options",
              options.changed
                  ? (options.base ?? "HEAD")
                  : process.env.TURBO_SCM_BASE || (yield* branchBase(root)),
          ];
    const patch = yield* runCommand(
        "git",
        [
            "-c",
            "core.quotePath=false",
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--no-prefix",
            "--unified=0",
            ...base,
            "--",
        ],
        { cwd: root, stripAnsi: false },
    );
    if (patch.code !== 0) return yield* Effect.fail(new Error(patch.stderr));

    let file = "";
    let line = 0;
    for (const row of patch.stdout.split("\n")) {
        if (row.startsWith("diff --git ")) line = 0;
        else if (!line && row.startsWith("+++ ")) {
            const path = row.slice(4).replace(/\t$/, "");
            file = path.startsWith('"') ? JSON.parse(path) : path;
        } else if (row.startsWith("@@ ")) {
            line = Number(row.match(/\+(\d+)/u)?.[1]);
        } else if (line && row.startsWith("+")) check(file, line++, row.slice(1));
        else if (line && row.startsWith(" ")) line++;
    }
    return findings;
});
