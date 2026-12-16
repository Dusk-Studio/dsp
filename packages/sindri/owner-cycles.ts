import { join } from "node:path";

import { Effect, FileSystem } from "effect";
import picomatch from "picomatch";

import { runCommand } from "./command.ts";
import type { Diagnostic } from "./config.ts";
import { checkGraph } from "./graph-checks.ts";
import type { SourceFacts } from "./layers.ts";

const baseline = ".sindri-owner-cycles";

export function sourceGraph(root: string, source: SourceFacts, files: string[]) {
    const generated = picomatch(source.generated ?? [], { dot: true });
    return checkGraph(
        root,
        source,
        files.filter((file) => !generated(file)),
    );
}

export function cycleSnapshot(findings: Diagnostic[]) {
    return findings
        .filter((item) => item.rule === "owner-cycle")
        .map((item) => JSON.stringify(item.importChain))
        .sort();
}

function entries(text: string) {
    const remaining = new Map<string, number[]>();
    for (const [index, entry] of text.split("\n").entries()) {
        if (!entry) continue;
        const lines = remaining.get(entry) ?? [];
        lines.push(index + 1);
        remaining.set(entry, lines);
    }
    return remaining;
}

const committedBaseline = Effect.fnUntraced(function* (
    root: string,
    base: string,
) {
    const git = Effect.fnUntraced(function* (args: string[]) {
        const result = yield* runCommand("git", args, {
            cwd: root,
            stripAnsi: false,
        });
        if (result.code !== 0)
            return yield* Effect.fail(
                new Error(
                    `Cannot read ${baseline} at ${base}: ${result.stderr.trim()}`,
                ),
            );
        return result.stdout;
    });
    const listing = yield* git([
        "ls-tree",
        "--end-of-options",
        base,
        "--",
        baseline,
    ]);
    if (!listing) return undefined;
    return entries(yield* git(["cat-file", "blob", `${base}:${baseline}`]));
});

// A local commit already includes any edits to the snapshot. Compare the
// branch too, independently of the ref used for partial file selection.
const branchBase = Effect.fnUntraced(function* (root: string) {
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

export const checkSource = Effect.fnUntraced(function* (
    root: string,
    source: SourceFacts,
    working: { files: string[]; untracked: string[] },
    base?: string,
) {
    const findings = yield* sourceGraph(root, source, working.files);
    if (!source.roots?.length && !source.owners?.length) return findings;
    const violation = (line: number, message: string): Diagnostic => ({
        tool: "sindri",
        rule: "owner-cycle",
        file: baseline,
        line,
        message,
    });
    if (working.untracked.includes(baseline))
        return [...findings, violation(1, `Stage ${baseline} before adoption`)];

    const fs = yield* FileSystem.FileSystem;
    const present = working.files.includes(baseline);
    const remaining = present
        ? entries(yield* fs.readFileString(join(root, baseline)))
        : new Map<string, number[]>();
    const growth = new Map<string, Diagnostic>();
    const refs = new Set([
        "HEAD",
        yield* branchBase(root),
        base || process.env.TURBO_SCM_BASE || "HEAD",
    ]);
    for (const ref of refs) {
        const previous = yield* committedBaseline(root, ref);
        if (!previous) continue;
        if (!present)
            return [
                ...findings,
                violation(1, `Keep ${baseline} even when empty`),
            ];
        for (const [entry, lines] of remaining)
            if (lines.length > (previous.get(entry)?.length ?? 0))
                growth.set(
                    entry,
                    violation(
                        lines[0] ?? 1,
                        `${baseline} cannot grow against ${ref}. Remove ${entry}.`,
                    ),
                );
    }
    // A repeated import consumes another occurrence. Line moves cost nothing.
    const result = findings.filter(
        (item) =>
            item.rule !== "owner-cycle" ||
            remaining.get(JSON.stringify(item.importChain))?.pop() === undefined,
    );
    for (const [entry, lines] of remaining)
        for (const line of lines)
            result.push(
                violation(
                    line,
                    `Stale cyclic import ${entry}. Remove this line.`,
                ),
            );
    return [...result, ...growth.values()];
});
