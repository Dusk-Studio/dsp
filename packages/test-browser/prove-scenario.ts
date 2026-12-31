#!/usr/bin/env bun
import { parseArgs } from "node:util";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem, Path, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { buildProof, readSide } from "./scenarios.ts";

const git = Effect.fn("scenario.git")(function* (args: string[]) {
    const child = yield* ChildProcess.make("git", args, {
        stdin: "ignore",
        stderr: "inherit",
    });
    const output = yield* child.stdout.pipe(Stream.decodeText(), Stream.mkString);
    const status = yield* child.exitCode;
    if (status !== 0)
        return yield* Effect.fail(`git ${args[0]} exited ${status}`);
    return output.trim();
}, Effect.scoped);

const checkout = Effect.fn("scenario.checkout")(function* (
    dir: string,
    revision: string,
) {
    const sha = yield* git([
        "rev-parse",
        "--verify",
        "--end-of-options",
        `${revision}^{commit}`,
    ]);
    yield* Effect.acquireRelease(
        git(["worktree", "add", "--quiet", "--detach", dir, sha]),
        () => git(["worktree", "remove", "--force", dir]).pipe(Effect.orDie),
    );
    return { dir, sha };
});

const shell = (cwd: string, script: string, env?: Record<string, string>) =>
    ChildProcess.make("bash", ["-eo", "pipefail", "-c", `exec >&2\n${script}`], {
        cwd,
        env,
        extendEnv: true,
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
    });

const decodeReport = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const formatProof = (proof: unknown) => JSON.stringify(proof, null, 2) + "\n";

const main = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { join, relative, resolve } = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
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
        return yield* Effect.fail(
            "Use dsp-prove-scenario --base REF [--head REF] [--setup COMMAND] --run COMMAND [--output DIR] FILE",
        );
    const root = yield* git(["rev-parse", "--show-toplevel"]);
    const path = relative(root, resolve(file));
    if (path === ".." || path.startsWith("../"))
        return yield* Effect.fail("Scenario must be inside the repository");

    const temp = yield* fs.makeTempDirectoryScoped({ prefix: "dsp-scenario-" });
    const before = yield* checkout(join(temp, "base"), base);
    const after = yield* checkout(join(temp, "head"), head);
    const scenario = yield* fs.realPath(join(after.dir, path));
    if (
        relative(after.dir, scenario).startsWith("../") ||
        (yield* fs.stat(scenario)).type !== "File"
    )
        return yield* Effect.fail("Scenario must be a file in the head checkout");
    if (setup) {
        for (const { dir } of [before, after]) {
            const status = yield* spawner.exitCode(shell(dir, setup));
            if (status !== 0) return yield* Effect.fail(`Setup exited ${status}`);
        }
    }

    // Reusing a report directory lets yesterday's pass survive today's startup crash.
    yield* fs.makeDirectory(output, { recursive: true });
    const dir = yield* fs.makeTempDirectory({
        directory: resolve(output),
        prefix: "proof-",
    });
    const execute = Effect.fn("scenario.execute")(function* (
        side: string,
        app: typeof before,
    ) {
        const out = join(dir, side);
        yield* fs.makeDirectory(out);
        const status = yield* spawner.exitCode(
            shell(after.dir, run, {
                DSP_SCENARIO_APP_DIR: app.dir,
                DSP_SCENARIO_FILE: scenario,
                DSP_SCENARIO_OUTPUT: out,
            }),
        );
        const report = yield* fs.readFileString(join(out, "report.json")).pipe(
            Effect.flatMap(decodeReport),
            Effect.orElseSucceed(() => undefined),
        );
        return readSide(app.sha, join(out, "results"), report, status);
    });
    const proof = buildProof(
        yield* execute("base", before),
        yield* execute("head", after),
        (capture) => relative(dir, capture),
    );
    const json = formatProof({ dir, ...proof });
    yield* fs.writeFileString(join(dir, "proof.json"), json);
    yield* fs.writeFileString(join(dir, "proof.md"), proof.markdown);
    process.stdout.write(json);
    return proof.exitCode;
});

try {
    process.exitCode = await Effect.runPromise(
        main.pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
} catch (error) {
    process.stderr.write(`${String(error)}\n`);
    process.exitCode = 2;
}
