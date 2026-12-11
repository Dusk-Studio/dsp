#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import { classify, readVitestReport, type Side } from "./prove.ts";

function quote(value: string) {
    return `'${value.replaceAll("'", "'\\''")}'`;
}
function main() {
    const args = process.argv.slice(2);
    const options = new Map<string, string>();
    const files: string[] = [];
    while (args.length) {
        const arg = args.shift();
        if (arg === undefined) break;
        if (
            arg === "--base" ||
            arg === "--run" ||
            arg === "--pkg" ||
            arg === "--config"
        ) {
            const value = args.shift();
            if (value === undefined) throw new Error(`Missing value for ${arg}.`);
            options.set(arg, value);
        } else if (arg === "--") files.push(...args.splice(0));
        else if (arg.startsWith("--")) throw new Error(`Unknown option ${arg}.`);
        else files.push(arg);
    }
    const base = options.get("--base");
    const template = options.get("--run");
    if (!base || !template || !template.includes("{files}"))
        throw new Error(
            "Use --base REF --run 'COMMAND {files}' [--pkg NAME] [--config PATH] [-- FILE...].",
        );
    const runTemplate = template;
    const root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
        encoding: "utf8",
    }).trim();
    if (!files.length)
        files.push(
            ...execFileSync(
                "git",
                [
                    "diff",
                    "--name-only",
                    "--diff-filter=ACMR",
                    "-z",
                    `${base}...HEAD`,
                    "--",
                    "*.test.ts",
                ],
                { cwd: root, encoding: "utf8" },
            )
                .split("\0")
                .filter(Boolean),
        );
    if (!files.length) throw new Error("No changed test files selected.");
    const paths = files.map((file) => {
        const full = resolve(root, file);
        const path = relative(root, full);
        if (
            !path ||
            path.startsWith("../") ||
            isAbsolute(path) ||
            !existsSync(full)
        )
            throw new Error(`Invalid test file: ${file}`);
        return path;
    });
    const temp = mkdtempSync(join(tmpdir(), "dsp-prove-"));
    const worktree = join(temp, "base");
    let added = false;
    try {
        execFileSync("git", ["worktree", "add", "--detach", worktree, base], {
            cwd: root,
            stdio: "inherit",
        });
        added = true;
        for (const file of paths) {
            const dest = join(worktree, file);
            mkdirSync(dirname(dest), { recursive: true });
            copyFileSync(join(root, file), dest);
        }
        function run(cwd: string, file: string, report: string): Side {
            const command = runTemplate
                .replaceAll("{files}", quote(join(cwd, file)))
                .replaceAll("{pkg}", quote(options.get("--pkg") ?? ""))
                .replaceAll("{config}", quote(options.get("--config") ?? ""));
            const result = spawnSync(
                "bash",
                [
                    "-eo",
                    "pipefail",
                    "-c",
                    `${command} --reporter=json --outputFile=${quote(report)}`,
                ],
                { cwd, stdio: "inherit" },
            );
            try {
                const json: unknown = JSON.parse(readFileSync(report, "utf8"));
                return readVitestReport(json, result.status);
            } catch {
                return "unavailable";
            }
        }
        console.log(
            "| Test | Base | Head | Verdict |\n| --- | --- | --- | --- |",
        );
        let failed = false;
        let unavailable = false;
        for (const [index, file] of paths.entries()) {
            const baseResult = run(
                worktree,
                file,
                join(temp, `base-${index}.json`),
            );
            const headResult = run(root, file, join(temp, `head-${index}.json`));
            const verdict = classify(baseResult, headResult);
            if (verdict !== "proven") failed = true;
            if (verdict === "cannot load on base") unavailable = true;
            console.log(
                `| ${file.replaceAll("|", "\\|")} | ${baseResult} | ${headResult} | ${verdict} |`,
            );
        }
        process.exitCode = unavailable ? 3 : failed ? 1 : 0;
    } finally {
        if (added)
            execFileSync("git", ["worktree", "remove", "--force", worktree], {
                cwd: root,
                stdio: "inherit",
            });
        rmSync(temp, { recursive: true, force: true });
    }
}
try {
    main();
} catch (error) {
    console.error(error);
    process.exitCode = 2;
}
