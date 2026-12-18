import { join } from "node:path";

import { Effect, FileSystem } from "effect";

import { runCommand } from "./command.ts";
import type { Diagnostic } from "./config.ts";
import { branchBase } from "./file-selection.ts";
import { hasLocalPath, localPathMessage } from "./local-path.ts";

export const checkLocalPaths = Effect.fnUntraced(function* (
    root: string,
    options: { changed: boolean; staged: boolean; base?: string },
    untracked: string[],
    exceptions: readonly string[] = [],
) {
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
    const fs = yield* FileSystem.FileSystem;
    for (const path of untracked) {
        const text = yield* fs.readFileString(join(root, path));
        if (!text.includes("\0"))
            text.split("\n").forEach((row, index) => check(path, index + 1, row));
    }
    return findings;
});
