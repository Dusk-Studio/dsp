import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { stripVTControlCharacters } from "node:util";

import { mimirConfig, openReport } from "@dusk/test-artifacts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Schema } from "effect";

const [task, ...args] = process.argv.slice(2);
const kind = { "test:unit": "unit", "test:db": "db", "test:browser": "browser" }[
    task
];
if (!kind) throw new Error(`Unknown Turbo test task: ${task}`);

const mode = process.env.DSP_TURBO_CACHE ?? "";
if (!["", "local:rw,remote:rw", "local:,remote:w"].includes(mode)) {
    throw new Error("Invalid DSP_TURBO_CACHE mode");
}

const env = { ...process.env };
for (const name of [
    "TURBO_API",
    "TURBO_TEAM",
    "TURBO_TOKEN",
    "TURBO_REMOTE_CACHE_SIGNATURE_KEY",
]) {
    const value = env[`DSP_${name}`] ?? env[name];
    if (mode && value) env[name] = value;
    else delete env[name];
    delete process.env[name];
    delete process.env[`DSP_${name}`];
    delete env[`DSP_${name}`];
}

const run = spawn(
    "pnpm",
    [
        "exec",
        "turbo",
        "run",
        task,
        `--cache=${mode || "local:,remote:"}`,
        ...(mode ? ["--summarize"] : []),
        ...args,
    ],
    { env, stdio: ["inherit", mode ? "pipe" : "inherit", "inherit"] },
);
const exited = new Promise((resolveExit, reject) => {
    run.once("error", reject);
    run.once("close", resolveExit);
});

let summaryPath;
if (run.stdout) {
    // Capture this invocation's summary even if another Turbo run finishes nearby.
    for await (const line of createInterface({ input: run.stdout })) {
        console.log(line);
        const summary = /^Summary:\s+(.+\.json)\s*$/u.exec(
            stripVTControlCharacters(line),
        );
        if (summary) summaryPath = resolve(summary[1]);
    }
}

process.exitCode = (await exited) ?? 1;
if (mode && (summaryPath || process.exitCode === 0)) {
    if (
        !summaryPath ||
        dirname(summaryPath) !== resolve(".turbo/runs") ||
        !/^[a-zA-Z0-9]+\.json$/u.test(basename(summaryPath))
    ) {
        throw new Error("Turbo did not produce a readable run summary");
    }
    const summary = JSON.parse(await readFile(summaryPath, "utf8"));
    const hits = summary.tasks.filter(
        (entry) =>
            entry.task === task && entry.command && entry.cache.status === "HIT",
    );
    if (hits.length) {
        const { project, name, modules } = Schema.decodeUnknownSync(
            Schema.fromJsonString(mimirConfig),
            { onExcessProperty: "error" },
        )(await readFile("mimir.json", "utf8"));
        const pull = /^refs\/pull\/(\d+)\/merge$/u.exec(
            process.env.GITHUB_REF ?? "",
        );
        const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repository } =
            process.env;
        const pr =
            pull && server && repository
                ? `${server}/${repository}/pull/${pull[1]}`
                : undefined;
        for (const entry of hits) {
            const source = entry.cache.source === "REMOTE" ? "remote" : "local";
            const note = `${entry.taskId} ${entry.hash}: turbo ${source} cache hit`;
            await Effect.runPromise(
                Effect.gen(function* () {
                    const writer = yield* openReport({
                        root: process.cwd(),
                        project,
                        projectName: name,
                        modules,
                        kind,
                        groups: [],
                        files: [],
                        command: `turbo run ${task}`,
                        note,
                        planned: 0,
                        ...(pr === undefined ? {} : { pr }),
                    });
                    yield* writer.close();
                }).pipe(Effect.provide(NodeServices.layer)),
            );
            console.log(note);
        }
    }
}
