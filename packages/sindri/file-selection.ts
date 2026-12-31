import { join } from "node:path";

import { Effect, FileSystem } from "effect";
import picomatch from "picomatch";

import { runCommand } from "./command.ts";

const gitPaths = Effect.fnUntraced(function* (
    root: string,
    args: readonly string[],
) {
    const result = yield* runCommand("git", args, {
        cwd: root,
        stripAnsi: false,
    });
    if (result.code !== 0)
        return yield* Effect.fail(
            new Error(`Cannot select files with Git: ${result.stderr.trim()}`),
        );
    return result.stdout.split("\0").filter(Boolean);
});

export const workingFiles = Effect.fnUntraced(function* (
    root: string,
    paths: readonly string[] = [],
) {
    const fs = yield* FileSystem.FileSystem;
    const excluded = picomatch(["**/node_modules/**", "**/.codex/**"], {
        dot: true,
    });
    const [tracked, untracked] = yield* Effect.all(
        [
            gitPaths(root, [
                "--literal-pathspecs",
                "ls-files",
                "-z",
                "--cached",
                "--",
                ...paths,
            ]),
            gitPaths(root, [
                "--literal-pathspecs",
                "ls-files",
                "-z",
                "--others",
                "--exclude-standard",
                "--",
                ...paths,
            ]),
        ],
        { concurrency: 2 },
    );
    const files = [...new Set([...tracked, ...untracked])].filter(
        (file) => !excluded(file),
    );
    const present = yield* Effect.forEach(
        files,
        (file) =>
            fs.lstat(join(root, file)).pipe(
                Effect.map((info) => info.type === "File"),
                Effect.orElseSucceed(() => false),
            ),
        { concurrency: 32 },
    );
    return { files: files.filter((_, index) => present[index]), untracked };
});

export const selectFiles = Effect.fnUntraced(function* (
    root: string,
    working: { files: string[]; untracked: string[] },
    options: { changed: boolean; staged: boolean; base?: string },
) {
    if (!options.changed && !options.staged) return working.files;
    const changed = yield* gitPaths(root, [
        "diff",
        "--name-only",
        "-z",
        "--diff-filter=ACMRT",
        ...(options.staged
            ? ["--cached"]
            : ["--end-of-options", options.base ?? "HEAD"]),
        "--",
    ]);
    const selected = new Set(
        options.changed ? [...changed, ...working.untracked] : changed,
    );
    return working.files.filter((file) => selected.has(file));
});

export const branchBase = Effect.fnUntraced(function* (root: string) {
    const actions = process.env.GITHUB_ACTIONS === "true";
    if (!actions) {
        const merge = yield* runCommand(
            "git",
            ["merge-base", "HEAD", "origin/main"],
            { cwd: root },
        );
        if (merge.code === 0) return merge.stdout.trim();
    }
    const parent = yield* runCommand(
        "git",
        ["rev-parse", "--verify", "--quiet", "HEAD^1"],
        { cwd: root },
    );
    if (parent.code === 0) return "HEAD^1";
    if (!actions) return "HEAD";
    if (process.env.TURBO_SCM_BASE) return process.env.TURBO_SCM_BASE;
    return yield* Effect.fail(
        new Error(
            "Fetch the first parent or set TURBO_SCM_BASE to a fetched commit",
        ),
    );
});
