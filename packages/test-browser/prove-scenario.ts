#!/usr/bin/env bun
import { execFileSync, spawnSync } from "node:child_process";
import {
    mkdirSync,
    mkdtempDisposableSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

import { buildProof, readSide } from "./scenarios.ts";

function git(...args: string[]) {
    return execFileSync("git", args, { encoding: "utf8" }).trim();
}

function checkout(dir: string, revision: string) {
    const sha = git(
        "rev-parse",
        "--verify",
        "--end-of-options",
        `${revision}^{commit}`,
    );
    git("worktree", "add", "--quiet", "--detach", dir, sha);
    return {
        dir,
        sha,
        [Symbol.dispose]() {
            git("worktree", "remove", "--force", dir);
        },
    };
}

function report(path: string): unknown {
    try {
        return JSON.parse(readFileSync(path, "utf8"));
    } catch {
        return undefined;
    }
}

function main() {
    const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: {
            base: { type: "string" },
            head: { type: "string", default: "HEAD" },
            output: { type: "string", default: ".artifacts/scenarios" },
            setup: { type: "string" },
            run: { type: "string" },
        },
    });
    const [file] = positionals;
    const { base, head, output, setup, run } = values;
    if (!base || !run || !file || positionals.length !== 1)
        throw new Error(
            "Use dsp-prove-scenario --base REF [--head REF] [--setup COMMAND] --run COMMAND [--output DIR] FILE",
        );
    const root = git("rev-parse", "--show-toplevel");
    const path = relative(root, resolve(file));
    if (path.startsWith("../"))
        throw new Error("Scenario must be inside the repository");

    using temp = mkdtempDisposableSync(join(tmpdir(), "dsp-scenario-"));
    using before = checkout(join(temp.path, "base"), base);
    using after = checkout(join(temp.path, "head"), head);
    const scenario = realpathSync(join(after.dir, path));
    if (
        relative(after.dir, scenario).startsWith("../") ||
        !statSync(scenario).isFile()
    )
        throw new Error("Scenario must be a file in the head checkout");
    if (setup) {
        for (const { dir } of [before, after]) {
            execFileSync("bash", ["-eo", "pipefail", "-c", setup], {
                cwd: dir,
                stdio: ["ignore", 2, 2],
            });
        }
    }

    // Reusing a report directory lets yesterday's pass survive today's startup crash.
    mkdirSync(output, { recursive: true });
    const dir = mkdtempSync(resolve(output, "proof-"));
    const execute = (side: string, app: typeof before) => {
        const out = join(dir, side);
        mkdirSync(out);
        const child = spawnSync("bash", ["-eo", "pipefail", "-c", run], {
            cwd: after.dir,
            stdio: ["ignore", 2, 2],
            env: {
                ...process.env,
                DSP_SCENARIO_APP_DIR: app.dir,
                DSP_SCENARIO_FILE: scenario,
                DSP_SCENARIO_OUTPUT: out,
            },
        });
        if (child.error) throw child.error;
        return readSide(
            app.sha,
            join(out, "results"),
            report(join(out, "report.json")),
            child.status,
        );
    };
    const proof = buildProof(
        execute("base", before),
        execute("head", after),
        (capture) => relative(dir, capture),
    );
    const json = JSON.stringify({ dir, ...proof }, null, 2) + "\n";
    writeFileSync(join(dir, "proof.json"), json);
    writeFileSync(join(dir, "proof.md"), proof.markdown);
    process.stdout.write(json);
    return proof.exitCode;
}

try {
    process.exitCode = main();
} catch (error) {
    process.stderr.write(`${String(error)}\n`);
    process.exitCode = 2;
}
