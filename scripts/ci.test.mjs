import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
    chmodSync,
    cpSync,
    mkdirSync,
    mkdtempDisposableSync,
    readFileSync,
    renameSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { openReport, reportPush, sindriResultsPush } from "@dusk/test-artifacts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Schema } from "effect";

import {
    parseVoyagerReceipt,
    readVoyagerCredentials,
    restoreShardHandoffs,
    restoreVoyagerHandoff,
    voyagerArtifactHash,
} from "./ci-cache.mjs";
import { submitMimirRun } from "./ci-mimir.mjs";

const ciScript = new URL("ci.mjs", import.meta.url);
const passingResult = {
    checks: ["typecheck"],
    checkRuns: [{ checkKey: "command:0", name: "typecheck" }],
    diagnostics: [],
    commandViolations: [],
    toolFailures: [],
    exceptionCount: 0,
};

await test("CI handoffs use voyager0 without artifact storage, log chunks or cleanup permissions", () => {
    const reusable = readFileSync(
        new URL("../.github/workflows/reusable-ci.yml", import.meta.url),
        "utf8",
    );
    const caller = readFileSync(
        new URL("../.github/workflows/ci.yml", import.meta.url),
        "utf8",
    );
    assert.doesNotMatch(reusable, /actions\/(?:upload|download)-artifact/u);
    assert.doesNotMatch(reusable, /DSP_HANDOFF_(?:BEGIN|CHUNK|END)/u);
    assert.doesNotMatch(reusable, /actions: write/u);
    assert.doesNotMatch(caller, /cleanup:/u);
    assert.match(reusable, /DSP_HANDOFF_VOYAGER/u);
    assert.match(reusable, /actions\/cache\/save@/u);
});

await test("voyager0 handoff round-trips files over HTTP with sha256 verification and retry", async () => {
    const reusable = readFileSync(
        new URL("../.github/workflows/reusable-ci.yml", import.meta.url),
        "utf8",
    );
    const rawScript = reusable.match(
        /^ {14}run: &put-voyager-handoff \|\n((?:^ {18}.*\n|^\n)+)/mu,
    )?.[1];
    assert.ok(rawScript);
    const script = rawScript.replace(/^ {18}/gmu, "");

    const store = new Map();
    let getAttempts = 0;
    let emittedLog = "";
    const server = createServer((req, res) => {
        const url = new URL(req.url, "http://127.0.0.1");
        if (url.pathname === "/repos/Dusk-Studio/dsp/actions/jobs/99/logs") {
            res.writeHead(200, { "content-type": "text/plain" });
            res.end(emittedLog);
            return;
        }
        const match = /^\/v8\/artifacts\/([0-9a-f]{64})$/u.exec(url.pathname);
        if (!match) {
            res.writeHead(404);
            res.end();
            return;
        }
        if (req.headers.authorization !== "Bearer fixture-token") {
            res.writeHead(401);
            res.end();
            return;
        }
        if (url.searchParams.get("slug") !== "fixture-team") {
            res.writeHead(400);
            res.end();
            return;
        }
        const hash = match[1];
        if (req.method === "PUT") {
            if (!/^[0-9a-f]{64}$/u.test(req.headers["x-artifact-tag"] ?? "")) {
                res.writeHead(400);
                res.end("missing x-artifact-tag");
                return;
            }
            const chunks = [];
            req.on("data", (c) => chunks.push(c));
            req.on("end", () => {
                store.set(hash, Buffer.concat(chunks));
                res.writeHead(200, { "content-type": "application/json" });
                res.end('{"urls":[]}');
            });
            return;
        }
        if (req.method === "GET") {
            getAttempts++;
            if (getAttempts === 1) {
                res.writeHead(503);
                res.end("transient");
                return;
            }
            const body = store.get(hash);
            if (!body) {
                res.writeHead(404);
                res.end();
                return;
            }
            res.writeHead(200, { "content-type": "application/octet-stream" });
            res.end(body);
        }
    });
    await new Promise((resolveListen) =>
        server.listen(0, "127.0.0.1", resolveListen),
    );
    try {
        const { port } = server.address();
        const api = `http://127.0.0.1:${port}`;
        using workspace = mkdtempDisposableSync(
            join(tmpdir(), "dsp-voyager-handoff-"),
        );
        const cwd = workspace.path;
        mkdirSync(join(cwd, ".git/dsp-handoff-env"), { recursive: true });
        writeFileSync(
            join(cwd, ".git/dsp-handoff-env/TURBO_API"),
            `TURBO_API='${api}'`,
        );
        writeFileSync(
            join(cwd, ".git/dsp-handoff-env/TURBO_TEAM"),
            "TURBO_TEAM='fixture-team'",
        );
        writeFileSync(
            join(cwd, ".git/dsp-handoff-env/TURBO_TOKEN"),
            "TURBO_TOKEN='fixture-token'",
        );
        writeFileSync(
            join(cwd, ".git/dsp-handoff-env/TURBO_REMOTE_CACHE_SIGNATURE_KEY"),
            "TURBO_REMOTE_CACHE_SIGNATURE_KEY='fixture-signing-key-with-32-bytes'",
        );
        mkdirSync(join(cwd, ".reports/run-1"), { recursive: true });
        writeFileSync(join(cwd, "mimir.json"), '{"project":"dsp"}\n');
        writeFileSync(
            join(cwd, ".reports/run-1/report.json"),
            '{"status":"passed"}\n',
        );
        const key = "dsp-handoff-42-1-mimir-99";
        const emitted = await new Promise((resolveRun, rejectRun) => {
            const child = spawn("bash", ["-eo", "pipefail", "-c", script], {
                cwd,
                env: {
                    ...process.env,
                    GITHUB_WORKSPACE: cwd,
                    GITHUB_REPOSITORY: "Dusk-Studio/dsp",
                    RUNNER_TEMP: cwd,
                    DSP_HANDOFF_KEY: key,
                    DSP_HANDOFF_PATHS:
                        "mimir.json\nci-reports/sindri.json\n.reports/\n",
                    DSP_HANDOFF_STRIP_DIR: "",
                    DSP_HANDOFF_REQUIRE_FILES: "1",
                },
                stdio: ["ignore", "pipe", "pipe"],
            });
            let stdout = "";
            let stderr = "";
            child.stdout.on("data", (d) => (stdout += d));
            child.stderr.on("data", (d) => (stderr += d));
            child.on("error", rejectRun);
            child.on("close", (status) => resolveRun({ status, stdout, stderr }));
        });
        assert.equal(emitted.status, 0, emitted.stderr);
        emittedLog = emitted.stdout
            .split("\n")
            .map((line) => `2026-12-13T18:20:00.0000000Z ${line}`)
            .join("\n");
        const receipt = parseVoyagerReceipt(emittedLog, key);
        assert.equal(
            receipt.artifactHash,
            voyagerArtifactHash("Dusk-Studio/dsp", key),
        );
        const voyager = readVoyagerCredentials(join(cwd, ".git/dsp-handoff-env"));
        const restored = await restoreVoyagerHandoff(
            { api, token: "gh-token", repository: "Dusk-Studio/dsp" },
            99,
            key,
            voyager,
            async () => {},
        );
        assert.equal(getAttempts, 2);
        assert.equal(
            readFileSync(join(restored, "mimir.json"), "utf8"),
            '{"project":"dsp"}\n',
        );
        assert.equal(
            readFileSync(join(restored, ".reports/run-1/report.json"), "utf8"),
            '{"status":"passed"}\n',
        );
        // Tampered artifact on voyager0 must fail sha256 check.
        store.set(receipt.artifactHash, Buffer.from("corrupted"));
        await assert.rejects(
            () =>
                restoreVoyagerHandoff(
                    { api, token: "gh-token", repository: "Dusk-Studio/dsp" },
                    99,
                    key,
                    voyager,
                    async () => {},
                ),
            /integrity check failed/u,
        );
    } finally {
        server.closeAllConnections();
        await new Promise((resolveClose) => server.close(resolveClose));
    }
});

await test("fork PRs select jobs without Turbo cache OIDC", () => {
    const workflow = readFileSync(
        new URL("../.github/workflows/reusable-ci.yml", import.meta.url),
        "utf8",
    );
    const job = (name) =>
        workflow.match(
            new RegExp(`^    ${name}:\n(?:^ {8}.*\n|^\n)*`, "m"),
        )?.[0] ?? "";
    const policy =
        /\(github\.event_name == 'push' \|\| \(github\.event_name == 'pull_request' && github\.event\.pull_request\.head\.repo\.full_name == github\.repository/u;
    assert.doesNotMatch(workflow, /^ {4}cache-mode:/mu);
    assert.match(job("gate"), /DSP_TURBO_CACHE='local:rw,remote:rw'/u);
    for (const name of [
        "gate",
        "db",
        "unit-shard",
        "db-shard",
        "browser-shard",
    ]) {
        const uncached = job(name);
        const cached = job(`${name}-cache`);
        const ifLine = /^ {8}if: (.*)$/mu;
        assert.match(cached.match(ifLine)?.[1] ?? "", policy, name);
        if (name !== "db") {
            assert.match(uncached.match(ifLine)?.[1] ?? "", policy, name);
            assert.match(
                uncached.match(ifLine)?.[1] ?? "",
                /!\(github\.event_name == 'push'/u,
                name,
            );
            assert.doesNotMatch(
                uncached,
                /id-token: write|permissions: \*cache-permissions/u,
                name,
            );
        } else {
            assert.match(uncached, /needs\.db-cache\.result == 'skipped'/u);
        }
        assert.match(
            cached,
            /id-token: write|permissions: \*cache-permissions/u,
            name,
        );
    }
    for (const step of [
        "fetch-turbo-cache",
        "fetch-turbo-cache-team",
        "fetch-turbo-cache-token",
        "fetch-turbo-cache-signature",
        "prepare-turbo-cache",
    ]) {
        assert.match(
            job("gate"),
            new RegExp(
                String.raw`&${step}\n +name: [^\n]+\n +if: .*inputs\.turbo-remote-cache && endsWith\(github\.job, '-cache'\)`,
                "u",
            ),
        );
    }
    const keys = [
        ...job("gate").matchAll(/^ +secret-name: (TURBO_[A-Z_]+)$/gmu),
    ].map(([, key]) => key);
    assert.deepEqual(keys.slice(0, 4), [
        "TURBO_API",
        "TURBO_TEAM",
        "TURBO_TOKEN",
        "TURBO_REMOTE_CACHE_SIGNATURE_KEY",
    ]);
});

await test("turbo-remote-cache defaults to true, honors opt-out and fork safety, and skipped jobs report success", () => {
    const workflow = readFileSync(
        new URL("../.github/workflows/reusable-ci.yml", import.meta.url),
        "utf8",
    );
    const inputDefault = workflow.match(
        /^ {12}turbo-remote-cache:\n(?:^ {16}.*\n)*?^ {16}default: (\S+)$/mu,
    )?.[1];
    assert.equal(inputDefault, "true", "turbo-remote-cache must default to true");

    const job = (name) =>
        workflow.match(
            new RegExp(`^    ${name}:\\n(?:^ {8}.*\\n|^\\n)*`, "m"),
        )?.[0] ?? "";
    const evaluateExpression = (expression, context) => {
        const js = expression.replace(
            /\b(inputs|needs|outputs|env)\.([\w-]+)/gu,
            (_, root, key) => `${root}[${JSON.stringify(key)}]`,
        );
        return runInNewContext(
            js,
            {
                cancelled: () => false,
                always: () => true,
                endsWith: (value, suffix) => String(value).endsWith(suffix),
                contains: (list, value) => list.includes(value),
                ...context,
            },
            { timeout: 1000 },
        );
    };
    const evaluateField = (name, field, context) => {
        const block = job(name);
        const inline = block.match(
            new RegExp(`^ {8,12}${field}: \\$\\{\\{ (.*) \\}\\}$`, "m"),
        )?.[1];
        const folded = block.match(
            new RegExp(`^ {8,12}${field}: >-\\n((?:^ {12,16}.*\\n)+)`, "m"),
        )?.[1];
        const expression =
            inline ??
            folded
                ?.replace(/\s+/gu, " ")
                .trim()
                .match(/^\$\{\{ (.*) \}\}$/u)?.[1];
        assert.ok(expression, `${name}.${field}`);
        return evaluateExpression(expression, context);
    };
    const evaluateStepIf = (jobName, stepPattern, context) => {
        const match = job(jobName).match(
            new RegExp(
                `${stepPattern}[\\s\\S]*?\\n {14}if: \\$\\{\\{ (.*) \\}\\}$`,
                "m",
            ),
        )?.[1];
        assert.ok(match, `${jobName}:${stepPattern}`);
        return evaluateExpression(match, context);
    };

    const baseInputs = {
        "main-tree-skip": true,
        "skip-docs-only": true,
        "browser-selection": "selected",
        "db-selection": "selected",
        "db-shards": 2,
        "browser-shards": 2,
        "unit-shards": 2,
        "browser-plan-command": "",
        "browser-build-command": "pnpm ci:browser:build",
        "tool-mode": false,
        "mimir-run-id": 0,
        "turbo-remote-cache": inputDefault === "true",
    };
    const baseNeeds = {
        "tree-proof": {
            result: "success",
            outputs: {
                reused: "",
                "docs-only": "false",
                "browser-shards": "[1,2]",
                "unit-shards": "[1,2]",
                "db-shards": "[1,2]",
            },
        },
        plan: { result: "skipped", outputs: { "build-attempt": "" } },
        "plan-cache": { result: "success", outputs: { "build-attempt": "1" } },
        gate: { result: "skipped", outputs: { "tested-commit": "" } },
        "gate-cache": {
            result: "success",
            outputs: { "tested-commit": "a".repeat(40) },
        },
        "browser-shard": { result: "skipped" },
        "browser-shard-cache": { result: "success" },
        "unit-shard": { result: "skipped" },
        "unit-shard-cache": { result: "success" },
        "db-shard": { result: "skipped" },
        "db-shard-cache": { result: "success" },
        "db-cache": { result: "skipped", outputs: { "tested-commit": "" } },
        db: { result: "success", outputs: { "tested-commit": "a".repeat(40) } },
        unit: { result: "success", outputs: { "tested-commit": "a".repeat(40) } },
        browser: {
            result: "success",
            outputs: { "tested-commit": "a".repeat(40) },
        },
    };
    const sameRepoPr = {
        event_name: "pull_request",
        repository: "Dusk-Studio/dsp",
        job: "",
        event: {
            pull_request: {
                draft: false,
                head: { repo: { full_name: "Dusk-Studio/dsp" } },
            },
        },
    };
    const forkPr = {
        event_name: "pull_request",
        repository: "Dusk-Studio/dsp",
        job: "",
        event: {
            pull_request: {
                draft: false,
                head: { repo: { full_name: "someone/dsp" } },
            },
        },
    };

    // Same-repo PR with default turbo-remote-cache: true uses cached jobs and never bypasses cache.
    for (const [cached, uncached] of [
        ["gate-cache", "gate"],
        ["plan-cache", "plan"],
        ["browser-shard-cache", "browser-shard"],
        ["unit-shard-cache", "unit-shard"],
        ["db-shard-cache", "db-shard"],
    ]) {
        const ctx = { inputs: baseInputs, needs: baseNeeds, github: sameRepoPr };
        assert.equal(evaluateField(cached, "if", ctx), true, `PR runs ${cached}`);
        assert.equal(
            evaluateField(uncached, "if", ctx),
            false,
            `PR skips ${uncached}`,
        );
        if (cached !== "plan-cache") {
            assert.equal(
                evaluateStepIf("gate", "&prepare-turbo-cache", {
                    ...ctx,
                    github: { ...sameRepoPr, job: cached },
                }),
                true,
                `PR fetches Turbo cache in ${cached}`,
            );
        }
    }
    assert.equal(
        evaluateField("db-cache", "if", {
            inputs: { ...baseInputs, "db-shards": 1 },
            needs: baseNeeds,
            github: sameRepoPr,
        }),
        true,
        "PR with db-shards=1 runs db-cache",
    );

    // Explicit opt-out (turbo-remote-cache: false) disables Turbo cache fetch and runs uncached plan.
    const optOutInputs = { ...baseInputs, "turbo-remote-cache": false };
    assert.equal(
        evaluateField("plan", "if", {
            inputs: optOutInputs,
            needs: baseNeeds,
            github: sameRepoPr,
        }),
        true,
        "opt-out runs uncached plan",
    );
    assert.equal(
        evaluateField("plan-cache", "if", {
            inputs: optOutInputs,
            needs: baseNeeds,
            github: sameRepoPr,
        }),
        false,
        "opt-out skips plan-cache",
    );
    assert.equal(
        evaluateStepIf("gate", "&prepare-turbo-cache", {
            inputs: optOutInputs,
            needs: baseNeeds,
            github: { ...sameRepoPr, job: "gate-cache" },
        }),
        false,
        "opt-out skips Turbo cache fetch in *-cache jobs",
    );

    // Fork PRs stay on uncached jobs with default turbo-remote-cache: true.
    const forkNeeds = {
        ...baseNeeds,
        plan: { result: "success", outputs: { "build-attempt": "1" } },
        "plan-cache": { result: "skipped", outputs: { "build-attempt": "" } },
        gate: { result: "success", outputs: { "tested-commit": "a".repeat(40) } },
        "gate-cache": { result: "skipped", outputs: { "tested-commit": "" } },
        "browser-shard": { result: "success" },
        "browser-shard-cache": { result: "skipped" },
        "unit-shard": { result: "success" },
        "unit-shard-cache": { result: "skipped" },
        "db-shard": { result: "success" },
        "db-shard-cache": { result: "skipped" },
    };
    for (const [cached, uncached] of [
        ["gate-cache", "gate"],
        ["plan-cache", "plan"],
        ["browser-shard-cache", "browser-shard"],
        ["unit-shard-cache", "unit-shard"],
        ["db-shard-cache", "db-shard"],
    ]) {
        const ctx = { inputs: baseInputs, needs: forkNeeds, github: forkPr };
        assert.equal(
            evaluateField(cached, "if", ctx),
            false,
            `fork skips ${cached}`,
        );
        assert.equal(
            evaluateField(uncached, "if", ctx),
            true,
            `fork runs ${uncached}`,
        );
        assert.equal(
            evaluateStepIf("gate", "&prepare-turbo-cache", {
                ...ctx,
                github: { ...forkPr, job: uncached },
            }),
            false,
            `fork never fetches Turbo cache in ${uncached}`,
        );
    }
    assert.equal(
        evaluateField("db-cache", "if", {
            inputs: { ...baseInputs, "db-shards": 1 },
            needs: forkNeeds,
            github: forkPr,
        }),
        false,
        "fork skips db-cache",
    );

    // Skipped twins and empty selections let fan-in and downstream jobs report success.
    assert.equal(
        evaluateField("browser", "DSP_CI_SHARD_RESULT", {
            inputs: baseInputs,
            needs: baseNeeds,
            github: sameRepoPr,
        }),
        "success",
    );
    assert.equal(
        evaluateField("unit", "DSP_CI_SHARD_RESULT", {
            inputs: baseInputs,
            needs: baseNeeds,
            github: sameRepoPr,
        }),
        "success",
    );
    assert.equal(
        evaluateField("db", "DSP_CI_SHARD_RESULT", {
            inputs: baseInputs,
            needs: baseNeeds,
            github: sameRepoPr,
        }),
        "success",
    );
    assert.equal(
        evaluateField("mark-tree", "if", {
            inputs: baseInputs,
            needs: baseNeeds,
            github: sameRepoPr,
        }),
        true,
    );
    assert.equal(
        evaluateStepIf("browser-shard", "Require the browser build to pass", {
            inputs: baseInputs,
            needs: baseNeeds,
            github: sameRepoPr,
        }),
        false,
        "browser-shard accepts succeeded plan-cache when plan is skipped",
    );
    assert.equal(
        evaluateStepIf("browser-shard", "Require the browser build to pass", {
            inputs: optOutInputs,
            needs: forkNeeds,
            github: sameRepoPr,
        }),
        false,
        "browser-shard accepts succeeded plan when plan-cache is skipped",
    );
    const dbCacheSuccessNeeds = {
        ...baseNeeds,
        "db-shard": { result: "skipped" },
        "db-shard-cache": { result: "skipped" },
        "db-cache": {
            result: "success",
            outputs: { "tested-commit": "a".repeat(40) },
        },
    };
    const dbSingleInputs = { ...baseInputs, "db-shards": 1 };
    assert.equal(
        evaluateField("db", "DSP_CI_AGGREGATE_ONLY", {
            inputs: dbSingleInputs,
            needs: dbCacheSuccessNeeds,
            github: sameRepoPr,
        }),
        "true",
    );
    assert.equal(
        evaluateStepIf("db", "Require cached DB job to pass", {
            inputs: dbSingleInputs,
            needs: dbCacheSuccessNeeds,
            github: sameRepoPr,
        }),
        false,
    );
    const emptySelectionInputs = {
        ...baseInputs,
        "browser-selection": "empty",
        "db-selection": "empty",
    };
    assert.equal(
        evaluateField("browser", "if", {
            inputs: emptySelectionInputs,
            needs: baseNeeds,
            github: sameRepoPr,
        }),
        true,
    );
    assert.equal(
        evaluateField("browser", "DSP_CI_AGGREGATE_ONLY", {
            inputs: emptySelectionInputs,
            needs: baseNeeds,
            github: sameRepoPr,
        }),
        "true",
    );
    assert.equal(
        evaluateField("db", "if", {
            inputs: emptySelectionInputs,
            needs: baseNeeds,
            github: sameRepoPr,
        }),
        true,
    );
    assert.equal(
        evaluateField("db", "DSP_CI_AGGREGATE_ONLY", {
            inputs: emptySelectionInputs,
            needs: baseNeeds,
            github: sameRepoPr,
        }),
        "true",
    );
});

await test("the opt-in browser build follows the plan and feeds both shard jobs", () => {
    const workflow = browserBuildWorkflow();
    const producer = workflow.job("plan");
    assert.match(producer, /^        needs: tree-proof$/mu);
    assert.match(
        producer,
        /^        runs-on: \$\{\{ inputs\.browser-runner \|\| inputs\.runner \}\}$/mu,
    );
    assert.match(producer, /run: pnpm install --frozen-lockfile/u);
    assert.match(
        producer,
        /key: dsp-handoff-\$\{\{ github.run_id \}\}-\$\{\{ github.run_attempt \}\}-browser-build-\$\{\{ job.check_run_id \}\}/u,
    );
    const cachedProducer = workflow.job("plan-cache");
    assert.match(cachedProducer, /^        needs: tree-proof$/mu);
    assert.match(cachedProducer, /^        permissions: \*cache-permissions$/mu);
    assert.match(cachedProducer, /^        steps: \*plan-steps$/mu);
    for (const name of ["browser-shard", "browser-shard-cache"]) {
        const shard = workflow.job(name);
        assert.match(
            shard,
            /^        needs: \[tree-proof, plan, plan-cache\]$/mu,
        );
        assert.match(
            shard,
            /^        if: .*\(\(inputs\.browser-plan-command == '' && inputs\.browser-build-command == ''\) \|\| needs\.plan\.result == 'success' \|\| needs\.plan-cache\.result == 'success' \|\| inputs\.browser-build-command != ''\)/mu,
        );
    }
    const shard = workflow.job("browser-shard");
    assert.match(
        shard,
        /if: .*inputs\.browser-build-command != '' && \(\(needs\.plan-cache\.result != 'success' && needs\.plan\.result != 'success'\) \|\| \(needs\.plan-cache\.outputs\.build-attempt == '' && needs\.plan\.outputs\.build-attempt == ''\)\)/u,
    );
    assert.match(
        shard,
        /key: dsp-handoff-\$\{\{ github.run_id \}\}-\$\{\{ needs.plan-cache.outputs.build-attempt \|\| needs.plan.outputs.build-attempt \}\}-browser-build-\$\{\{ needs.plan-cache.outputs.build-job \|\| needs.plan.outputs.build-job \}\}/u,
    );
    assert.ok(
        shard.indexOf("Verify and extract browser build") <
            shard.indexOf("Run pnpm ci:browser"),
    );
    assert.match(
        workflow.job("browser-shard-cache"),
        /steps: \*browser-shard-steps/u,
    );
});

await test("browser builds preserve paths, modes and included symlinks and require matching provenance", () => {
    const workflow = browserBuildWorkflow();
    const producer = workflow.script("plan", "Build and package browser outputs");
    const extract = workflow.script(
        "browser-shard",
        "Verify and extract browser build",
    );
    using workspace = mkdtempDisposableSync(join(tmpdir(), "dsp-browser-build-"));
    const cwd = workspace.path;
    const git = (...args) =>
        execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    git("init", "--quiet");
    const commit = () =>
        git(
            "-c",
            "user.name=DSP",
            "-c",
            "user.email=dsp@example.invalid",
            "commit",
            "--allow-empty",
            "--quiet",
            "-m",
            "fixture",
        );
    commit();
    const first = git("rev-parse", "HEAD");
    const env = {
        ...process.env,
        RUNNER_TEMP: cwd,
        GITHUB_RUN_ID: "42",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_OUTPUT: join(cwd, "output"),
        GITHUB_ENV: join(cwd, "env"),
        BUILD_ATTEMPT: "1",
        BUILD_PATHS:
            "apps/app/build/\napps/admin/build/\napps/app/alias\napps/app/generated/\napps/app/link\napps/app/latest\n",
        PRODUCER_JOB_ID: "456",
        BUILD_COMMAND: `mkdir -p apps/{app,admin}/build apps/app/generated/child
            git rev-parse HEAD > apps/app/build/.commit
            printf '#!/bin/sh\n' > apps/admin/build/server
            chmod +x apps/admin/build/server
            printf '<h1>Shared build</h1>\n' > apps/app/generated/index.html
            ln -sfn generated apps/app/alias
            ln -sfn ../../app/alias apps/admin/build/app
            ln -sfn generated/child apps/app/link
            ln -sfn link/../index.html apps/app/latest`,
    };
    const run = (script, overrides) =>
        spawnSync("bash", ["-eo", "pipefail", "-c", script], {
            cwd,
            env: { ...env, ...overrides },
            encoding: "utf8",
        });
    const failure = run(producer, { BUILD_COMMAND: "exit 12" });
    assert.equal(failure.status, 12, failure.stderr);
    const empty = run(producer, { BUILD_PATHS: "" });
    assert.equal(empty.status, 1, empty.stderr);
    assert.match(empty.stdout, /Set browser-build-paths/u);
    const omitted = run(producer, {
        BUILD_PATHS: "apps/app/alias",
    });
    assert.equal(omitted.status, 1, omitted.stderr);
    assert.match(
        omitted.stderr,
        /"apps\/app\/alias" needs "apps\/app\/generated"/u,
    );
    const broken = run(producer, {
        BUILD_PATHS: "apps/app/broken",
        PRODUCER_JOB_ID: "456",
        BUILD_COMMAND: "ln -s missing apps/app/broken",
    });
    assert.equal(broken.status, 1, broken.stderr);
    assert.match(broken.stderr, /unresolved target "missing"/u);
    const packed = run(producer);
    assert.equal(packed.status, 0, packed.stderr);
    const archive = join(cwd, ".dsp-browser-build-archive");
    assert.deepEqual(
        JSON.parse(readFileSync(join(archive, "manifest.json"), "utf8")),
        {
            commit: first,
            run: "42",
            attempt: "1",
            paths: [
                "apps/app/build",
                "apps/admin/build",
                "apps/app/alias",
                "apps/app/generated",
                "apps/app/link",
                "apps/app/latest",
            ],
        },
    );

    const manifest = join(archive, "manifest.json");
    renameSync(manifest, `${manifest}.backup`);
    assert.equal(run(extract).status, 1);
    renameSync(`${manifest}.backup`, manifest);
    assert.equal(run(extract, { BUILD_ATTEMPT: "2" }).status, 1);
    const unpacked = run(extract, { GITHUB_RUN_ATTEMPT: "2" });
    assert.equal(unpacked.status, 0, unpacked.stderr);
    const directory = join(cwd, "dsp-browser-build");
    assert.equal(
        readFileSync(env.GITHUB_ENV, "utf8"),
        `DSP_BROWSER_BUILD_DIR=${directory}\n`,
    );
    assert.equal(
        readFileSync(join(directory, "apps/app/build/.commit"), "utf8").trim(),
        first,
    );
    for (const alias of ["apps/app/alias", "apps/admin/build/app"]) {
        assert.equal(
            readFileSync(join(directory, alias, "index.html"), "utf8"),
            "<h1>Shared build</h1>\n",
        );
    }
    assert.equal(
        readFileSync(join(directory, "apps/app/latest"), "utf8"),
        "<h1>Shared build</h1>\n",
    );
    execFileSync("bash", [
        "-c",
        'test -x "$1"',
        "bash",
        join(directory, "apps/admin/build/server"),
    ]);
    commit();
    const mismatch = run(extract);
    assert.equal(mismatch.status, 1);
    assert.match(mismatch.stdout, /manifest does not match/u);
});

function browserBuildWorkflow() {
    const source = readFileSync(
        new URL("../.github/workflows/reusable-ci.yml", import.meta.url),
        "utf8",
    );
    const job = (name) =>
        source.match(new RegExp(`^    ${name}:\n(?:^ {8}.*\n|^\n)*`, "m"))?.[0] ??
        "";
    return {
        job,
        script(jobName, stepName) {
            const script = job(jobName).match(
                new RegExp(
                    `^ {12}- name: ${stepName}\n(?:^ {14}.*\n)*?^ {14}run: \\|\n((?:^ {18}.*\n|^\n)+)`,
                    "m",
                ),
            )?.[1];
            assert.ok(script, stepName);
            return script.replace(/^ {18}/gmu, "");
        },
    };
}

await test("tree-proof fallback env belongs only to test jobs", () => {
    const source = readFileSync(
        new URL("../.github/workflows/reusable-ci.yml", import.meta.url),
        "utf8",
    );
    const [workflow, jobs] = source.split("\njobs:\n");
    assert.doesNotMatch(workflow, /CI_TREE_PROOF:/u);
    const fallback = source.match(
        /CI_TREE_PROOF: &tree-proof-fallback \$\{\{ (.*) \}\}/u,
    )?.[1];
    assert.ok(fallback);
    const expression = fallback.replace(
        /\binputs\.([\w-]+)/gu,
        (_, key) => `inputs[${JSON.stringify(key)}]`,
    );
    for (const [event, enabled, toolMode, expected] of [
        ["push", true, false, "rejected"],
        ["push", false, false, ""],
        ["push", true, true, ""],
        ["pull_request", true, false, ""],
    ]) {
        assert.equal(
            runInNewContext(expression, {
                inputs: { "main-tree-skip": enabled, "tool-mode": toolMode },
                github: { event_name: event },
            }),
            expected,
        );
    }
    const testJobs = new Set([
        "gate",
        "gate-cache",
        "browser-shard",
        "browser-shard-cache",
        "unit-shard",
        "unit-shard-cache",
        "db-shard",
        "db-shard-cache",
        "db",
        "db-cache",
    ]);
    const envAnchors = new Map();
    for (const match of jobs.matchAll(
        /^ {4}([\w-]+):\n((?:^ {8}.*\n|^\n)*)/gmu,
    )) {
        const [, name, job] = match;
        let env =
            job.match(/^ {8}env:(?: &([\w-]+))?\n((?:^ {12}.*\n)+)/mu)?.[2] ?? "";
        const anchor = job.match(/^ {8}env: &([\w-]+)/mu)?.[1];
        if (anchor) envAnchors.set(anchor, env);
        const alias = job.match(/^ {8}env: \*([\w-]+)/mu)?.[1];
        if (alias) env = envAnchors.get(alias) ?? "";
        assert.equal(/CI_TREE_PROOF:/u.test(env), testJobs.has(name), name);
        if (testJobs.has(name)) testJobs.delete(name);
    }
    assert.equal(testJobs.size, 0, "every test job was checked");
});

await test("a rejected push proof ignores empty DB and browser selections", () => {
    const source = readFileSync(
        new URL("../.github/workflows/reusable-ci.yml", import.meta.url),
        "utf8",
    );
    const job = (name) =>
        source.match(
            new RegExp(`^ {4}${name}:\\n(?:^ {8}.*\\n|^\\n)*`, "m"),
        )?.[0] ?? "";
    const evaluate = (name, field, inputs, needs) => {
        const expression = job(name).match(
            new RegExp(`^ {8,12}${field}: \\$\\{\\{ (.*) \\}\\}$`, "m"),
        )?.[1];
        assert.ok(expression, `${name}.${field}`);
        const condition = expression
            .replace(
                /\b(inputs|needs|outputs)\.([\w-]+)/gu,
                (_, context, key) => `${context}[${JSON.stringify(key)}]`,
            )
            .replace("github.event.pull_request.labels.*.name", "[]");
        return runInNewContext(
            condition,
            {
                inputs,
                needs,
                github: { event_name: "push", event: { pull_request: {} } },
                cancelled: () => false,
                always: () => true,
                contains: (list, value) => list.includes(value),
            },
            { timeout: 1000 },
        );
    };
    const inputs = {
        "main-tree-skip": true,
        "skip-docs-only": true,
        "browser-selection": "empty",
        "db-selection": "empty",
        "db-shards": 8,
        "browser-shards": 6,
        "unit-shards": 2,
        "browser-plan-command": "",
        "browser-build-command": "",
        "tool-mode": false,
        "turbo-remote-cache": false,
    };
    const needs = {
        "tree-proof": {
            result: "success",
            outputs: {
                reused: "",
                "docs-only": "false",
                "browser-shards": "[1,2,3,4,5,6]",
                "unit-shards": "[1,2]",
                "db-shards": "[1,2,3,4,5,6,7,8]",
            },
        },
        "db-cache": { result: "skipped" },
        plan: { result: "skipped" },
        "plan-cache": { result: "skipped" },
    };
    assert.equal(
        evaluate("plan", "if", inputs, needs),
        false,
        "plan skipped without commands",
    );
    assert.equal(
        evaluate("plan-cache", "if", inputs, needs),
        false,
        "plan-cache skipped without commands",
    );
    assert.equal(
        evaluate(
            "plan-cache",
            "if",
            {
                ...inputs,
                "browser-build-command": "pnpm ci:browser:build",
                "turbo-remote-cache": true,
            },
            needs,
        ),
        false,
        "plan-cache skipped when browser-selection is empty on push",
    );
    assert.equal(
        evaluate(
            "plan-cache",
            "if",
            {
                ...inputs,
                "browser-selection": "selected",
                "browser-build-command": "pnpm ci:browser:build",
                "turbo-remote-cache": true,
            },
            needs,
        ),
        true,
        "plan-cache runs when browser-selection is non-empty and browser-build-command + turbo-remote-cache are set",
    );
    assert.equal(
        evaluate("browser-shard-cache", "if", inputs, needs),
        false,
        "browser-shard-cache skipped when browser-selection is empty on push",
    );
    assert.equal(
        evaluate(
            "browser-shard-cache",
            "if",
            { ...inputs, "browser-selection": "selected" },
            needs,
        ),
        true,
        "browser-shard-cache runs when browser-selection is non-empty",
    );
    for (const name of ["db-shard-cache", "unit-shard-cache"]) {
        assert.equal(evaluate(name, "if", inputs, needs), true, name);
    }
    assert.equal(evaluate("browser", "if", inputs, needs), true, "browser");
    assert.equal(
        evaluate("browser", "DSP_CI_REPORT_DIR", inputs, needs),
        "",
        "browser skips handoff restore when browser-selection is empty on push",
    );
    assert.equal(
        evaluate("browser", "DSP_CI_AGGREGATE_ONLY", inputs, needs),
        "true",
        "browser skips checkout when browser-selection is empty on push",
    );
    assert.equal(evaluate("db", "if", inputs, needs), true, "db");
    assert.equal(
        evaluate("db", "DSP_CI_REPORT_DIR", inputs, needs),
        "ci-reports/db",
    );
    for (const name of [
        "tree-proof",
        "gate",
        "gate-cache",
        "plan",
        "plan-cache",
        "unit-shard",
        "unit-shard-cache",
        "unit",
        "db-shard",
        "db-shard-cache",
        "db",
        "db-cache",
        "browser-shard",
        "browser-shard-cache",
        "browser",
    ]) {
        assert.equal(
            evaluate(
                name,
                "if",
                {
                    ...inputs,
                    "mimir-run-id": 123,
                    "browser-selection": "selected",
                },
                needs,
            ),
            false,
            name,
        );
    }
    needs["tree-proof"].outputs.reused = "true";
    for (const name of [
        "gate",
        "gate-cache",
        "plan",
        "plan-cache",
        "browser-shard",
        "unit-shard",
        "db-shard",
        "db",
        "db-cache",
        "browser",
        "unit",
    ]) {
        assert.equal(evaluate(name, "if", inputs, needs), false, name);
    }
    needs["tree-proof"].outputs.reused = "";
    needs["tree-proof"].outputs["docs-only"] = "true";
    for (const name of [
        "gate",
        "gate-cache",
        "plan",
        "plan-cache",
        "browser-shard",
        "unit-shard",
        "db-shard",
        "db",
        "db-cache",
        "browser",
        "unit",
    ]) {
        assert.equal(
            evaluate(name, "if", inputs, needs),
            false,
            `docs-only skips ${name}`,
        );
    }
    needs["tree-proof"].outputs["docs-only"] = "false";
    const shell = (anchor) => {
        const step = source.match(
            new RegExp(`^ {12}- &${anchor}\\n(?:^ {14}.*\\n)+`, "m"),
        )?.[0];
        const script = step?.match(/^ {14}run: \|\n((?:^ {18}.*\n)+)/mu)?.[1];
        assert.ok(script, anchor);
        return script;
    };
    using workspace = mkdtempDisposableSync(join(tmpdir(), "dsp-ci-fallback-"));
    const shardOutput = join(workspace.path, "shards-output");
    execFileSync("bash", ["-eo", "pipefail", "-c", shell("plan-shards")], {
        env: {
            ...process.env,
            BROWSER_SHARDS: "6",
            UNIT_SHARDS: "2",
            DB_SHARDS: "8",
            GITHUB_OUTPUT: shardOutput,
        },
    });
    const parsedShards = Object.fromEntries(
        readFileSync(shardOutput, "utf8")
            .trim()
            .split("\n")
            .map((line) => {
                const [k, v] = line.split("=");
                return [k, JSON.parse(v)];
            }),
    );
    for (const [kind, prefix, count] of [
        ["db", "db-results", 8],
        ["browser", "browser-blob", 6],
    ]) {
        const output = join(workspace.path, `${kind}-output`);
        const shards = parsedShards[kind];
        assert.deepEqual(
            shards,
            Array.from({ length: count }, (_, index) => index + 1),
        );
        const aggregate = spawnSync(
            "bash",
            ["-eo", "pipefail", "-c", shell("extract-shard-reports")],
            {
                env: {
                    ...process.env,
                    DSP_CI_SHARDS: JSON.stringify(shards),
                    DSP_CI_ARTIFACT_PREFIX: prefix,
                    RUNNER_TEMP: workspace.path,
                    GITHUB_STEP_SUMMARY: output,
                },
                encoding: "utf8",
            },
        );
        assert.equal(aggregate.status, 1, aggregate.stderr);
        assert.equal(
            [...aggregate.stdout.matchAll(/Missing shard cache:/gu)].length,
            count,
        );
    }
    assert.equal(
        evaluate(
            "db",
            "DSP_CI_AGGREGATE_ONLY",
            { ...inputs, "db-shards": 1 },
            needs,
        ),
        "",
    );
    assert.equal(
        evaluate(
            "db-cache",
            "if",
            { ...inputs, "db-shards": 1, "turbo-remote-cache": true },
            needs,
        ),
        true,
    );
    needs["tree-proof"].outputs.reused = "true";
    for (const name of ["plan", "browser-shard", "db-shard", "browser", "db"]) {
        assert.equal(evaluate(name, "if", inputs, needs), false, name);
    }
    needs["tree-proof"].outputs.reused = "";
    inputs["main-tree-skip"] = false;
    for (const name of ["browser-shard", "db-shard"]) {
        assert.equal(evaluate(name, "if", inputs, needs), false, name);
    }
});

await test("only the Turbo subprocess receives CI cache credentials", () => {
    using workspace = mkdtempDisposableSync(join(tmpdir(), "dsp-ci-cache-env-"));
    const cwd = workspace.path;
    const values = {
        TURBO_API: "fixture-url",
        TURBO_TEAM: "fixture-team",
        TURBO_TOKEN: "fixture-write-token",
        TURBO_REMOTE_CACHE_SIGNATURE_KEY: "fixture-signing-key-with-32-bytes",
    };
    writeFileSync(
        join(cwd, "pnpm"),
        `#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const expected = ${JSON.stringify(values)};
assert.equal(process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, undefined);
assert.equal(process.env.ACTIONS_ID_TOKEN_REQUEST_URL, undefined);
if (args[0] === "ci:gate") {
    assert.equal(existsSync(".git/dsp-cache-env"), false);
    const result = spawnSync(process.execPath, [process.env.CI_SCRIPT, "gate"], { stdio: "inherit" });
    process.exit(result.status ?? 1);
}
const turbo = args[0] === "exec" && args[1] === "turbo";
for (const [key, value] of Object.entries(expected)) {
    assert.equal(process.env[key], turbo ? value : undefined, args[0] + ":" + key);
    assert.equal(process.env["DSP_" + key], undefined, args[0] + ":DSP_" + key);
}
if (turbo) {
    mkdirSync(".turbo/runs", { recursive: true });
    writeFileSync(".turbo/runs/fixture.json", '{"tasks":[]}');
    console.log("Summary: .turbo/runs/fixture.json");
}
`,
        { mode: 0o755 },
    );
    writeFileSync(join(cwd, "turbo.json"), '{"tasks":{"test:unit":{}}}');
    const workflow = readFileSync(
        new URL("../.github/workflows/reusable-ci.yml", import.meta.url),
        "utf8",
    );
    const secrets = join(cwd, ".git/dsp-cache-env");
    mkdirSync(secrets, { recursive: true });
    for (const [key, value] of Object.entries(values)) {
        assert.ok(
            workflow.includes(
                `secret-name: ${key}\n                  export-type: file\n                  file-output-path: /.git/dsp-cache-env/${key}`,
            ),
        );
        writeFileSync(join(secrets, key), `${key}='${value}'`);
    }
    writeFileSync(join(cwd, "bun"), "#!/bin/sh\necho fixture\n", { mode: 0o755 });
    const script = workflow.match(
        /^ {14}run: &run-ci-stage \|\n((?:^ {18}.*\n)+)/mu,
    )?.[1];
    assert.ok(script);
    const resolved = script
        .replace(
            /\$\{\{ (?:inputs\.turbo-remote-cache && )?endsWith\(github\.job, '-cache'\) \}\}/gu,
            "true",
        )
        .replace(/\$\{\{ job\.services\.(postgres|redis)\.id \}\}/gu, "")
        .replace(/\$\{\{ github\.event_name.*?\}\}/gu, "local:rw,remote:rw");
    const envFile = join(cwd, "github-env");
    writeFileSync(envFile, "");
    const result = spawnSync("bash", ["-eo", "pipefail", "-c", resolved], {
        cwd,
        env: {
            ...process.env,
            PATH: `${cwd}:${process.env.PATH}`,
            CI_SCRIPT: fileURLToPath(ciScript),
            GITHUB_ACTIONS: "false",
            GITHUB_EVENT_PATH: "",
            GITHUB_ENV: envFile,
            GITHUB_WORKSPACE: cwd,
            CI_UNIT_SHARDED: "",
            CI_TREE_PROOF_REQUESTED: "",
            DSP_CI_TEST_STAGE: "gate",
            DSP_CI_CACHED_TOOL_MODE: "",
            ACTIONS_ID_TOKEN_REQUEST_URL: "fixture-oidc-url",
            ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture-oidc-token",
            RUNNER_OS: "Linux",
            RUNNER_ARCH: "ARM64",
        },
        encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^Summary: \.turbo\/runs\/fixture\.json$/mu);
    assert.equal(readFileSync(envFile, "utf8"), "");
});

await test("DSP uses hosted ARM and reusable jobs use runner inputs or light-runner", () => {
    const read = (file) =>
        readFileSync(
            new URL(`../.github/workflows/${file}.yml`, import.meta.url),
            "utf8",
        );
    const runners = (workflow) =>
        [...workflow.matchAll(/^ *runs-on: (.*)$/gmu)].map(
            ([, runner]) => runner,
        );
    const allowedReusable = new Set([
        "${{ inputs.light-runner || 'ubuntu-latest' }}",
        "${{ inputs.gate-runner || inputs.runner }}",
        "${{ inputs.unit-runner || inputs.runner }}",
        "${{ inputs.db-runner || inputs.runner }}",
        "${{ inputs.browser-runner || inputs.runner }}",
        "${{ (inputs.db-shards != 1 || (!(github.event_name == 'push' && inputs.main-tree-skip) && inputs.db-selection == 'empty') || needs.db-cache.result != 'skipped') && (inputs.light-runner || 'ubuntu-latest') || inputs.db-runner || inputs.runner }}",
    ]);
    const reusableRunners = runners(read("reusable-ci"));
    assert.ok(reusableRunners.length);
    for (const label of reusableRunners) {
        assert.ok(allowedReusable.has(label), `Unexpected runs-on: ${label}`);
    }
    for (const label of runners(read("submit-mimir"))) {
        assert.equal(label, "${{ inputs.runner }}");
    }
    assert.match(
        read("reusable-ci"),
        /uses: \.\/\.github\/workflows\/submit-mimir\.yml\n {8}with:\n {12}runner: \$\{\{ inputs\.light-runner \|\| 'ubuntu-latest' \}\}/u,
    );
    assert.match(read("ci"), /runner: ubuntu-24.04-arm/u);
});

await test("ci-turbo rejects write-only cache mode", () => {
    const result = spawnSync(
        process.execPath,
        [fileURLToPath(new URL("./ci-turbo.mjs", import.meta.url)), "test:unit"],
        {
            env: { ...process.env, DSP_TURBO_CACHE: "local:,remote:w" },
            encoding: "utf8",
        },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Invalid DSP_TURBO_CACHE mode/u);
});

await test("the split submission validates its trusted source before fetching credentials", () => {
    const workflow = readFileSync(
        new URL("../.github/workflows/submit-mimir.yml", import.meta.url),
        "utf8",
    );
    const validation = workflow.match(
        /Validate trusted submission source and destination[^]*?run: \|\n((?:^ {18}.*\n)+)/mu,
    );
    assert.ok(validation);
    assert.ok(validation.index < workflow.indexOf("Fetch Mimir ingest key"));
    for (const [repository, expected] of [
        ["Dusk-Studio/dsp", 0],
        ["someone-else/dsp", 1],
    ]) {
        const result = spawnSync(
            "bash",
            ["-eo", "pipefail", "-c", validation[1]],
            {
                env: {
                    ...process.env,
                    DSP_REPOSITORY: repository,
                    DSP_SHA: "a".repeat(40),
                    MIMIR_URL: "",
                },
                encoding: "utf8",
            },
        );
        assert.equal(result.status, expected, result.stdout);
    }
});

await test("a Markdown-only PR skips checks and a rejected push runs the full gate", () => {
    using workspace = mkdtempDisposableSync(join(tmpdir(), "dsp-docs-ci-"));
    const cwd = workspace.path;
    const git = (...args) =>
        execFileSync("git", args, {
            cwd,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
        }).trim();
    git("init");
    git(
        "-c",
        "user.name=DSP",
        "-c",
        "user.email=dsp@example.test",
        "commit",
        "--allow-empty",
        "-m",
        "Base",
    );
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(cwd, "README.md"), "# Fixture");
    git("add", "README.md");
    git(
        "-c",
        "user.name=DSP",
        "-c",
        "user.email=dsp@example.test",
        "commit",
        "-m",
        "Document it",
    );
    writeFileSync(
        join(cwd, "event.json"),
        JSON.stringify({ pull_request: { base: { sha: base } } }),
    );
    writeFileSync(
        join(cwd, "pnpm"),
        '#!/bin/sh\nprintf "%s\\n" "$1" >> calls\n',
        { mode: 0o755 },
    );
    const result = spawnSync(process.execPath, [ciScript.pathname, "gate"], {
        cwd,
        env: {
            ...process.env,
            PATH: `${cwd}:${process.env.PATH}`,
            GITHUB_ACTIONS: "false",
            GITHUB_EVENT_PATH: join(cwd, "event.json"),
            CI_UNIT_SHARDED: "",
        },
        encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.includes("No code changes"), true);

    writeFileSync(join(cwd, "calls"), "");
    writeFileSync(join(cwd, "event.json"), JSON.stringify({ before: base }));
    const rejected = spawnSync(process.execPath, [ciScript.pathname, "gate"], {
        cwd,
        env: {
            ...process.env,
            PATH: `${cwd}:${process.env.PATH}`,
            GITHUB_ACTIONS: "false",
            GITHUB_EVENT_PATH: join(cwd, "event.json"),
            CI_UNIT_SHARDED: "",
            CI_TREE_PROOF: "rejected",
        },
        encoding: "utf8",
    });
    assert.equal(rejected.status, 0, rejected.stderr);
    assert.equal(
        readFileSync(join(cwd, "calls"), "utf8"),
        "install\nquality\ntest:unit\n",
    );
});

async function runGate(
    qualityExit,
    {
        missingArchive = false,
        replay = false,
        reportStatus = 200,
        rerunGate = false,
        detached = false,
        fullToStatic = false,
        retryGitHub = false,
        unwritableSummary = false,
    } = {},
) {
    using workspace = mkdtempDisposableSync(join(tmpdir(), "dsp-ci-test-"));
    const cwd = workspace.path;
    const git = (...args) => execFileSync("git", args, { cwd, stdio: "ignore" });
    git("init");
    git(
        "-c",
        "user.name=DSP",
        "-c",
        "user.email=dsp@example.test",
        "commit",
        "--allow-empty",
        "-m",
        "Fixture",
    );
    cpSync(new URL("../mimir.json", import.meta.url), join(cwd, "mimir.json"));

    const reportId = await Effect.runPromise(
        Effect.gen(function* () {
            const writer = yield* openReport({
                root: cwd,
                project: "dusk-shared-packages",
                projectName: "Dusk shared packages",
                kind: "unit",
                groups: ["test-effect-unit"],
                modules: [],
                files: [],
                command: "pnpm test:unit",
            });
            yield* writer.append({
                key: "determinism",
                title: ["uses a deterministic clock"],
                file: "packages/test-effect/determinism.test.ts",
                module: "test-effect",
                attempt: 1,
                outcome: "passed",
                durationMs: 1,
                attachments: [],
            });
            yield* writer.close();
            return writer.id;
        }).pipe(Effect.provide(NodeServices.layer)),
    );
    const bin = join(cwd, "bin");
    mkdirSync(bin);
    const pnpm = join(bin, "pnpm");
    const result = qualityExit
        ? { error: { code: "EXECUTION_ERROR", message: "tool could not start" } }
        : passingResult;
    writeFileSync(
        pnpm,
        `#!/bin/sh
[ -z "$MIMIR_API_KEY" ] || exit 99
case "$1" in
    install) exit 0 ;;
    quality)
        [ "$2" = "--json-file" ] || exit 98
        printf '%s' '${JSON.stringify(result)}' > "$3"
        exit ${qualityExit} ;;
    test:unit)
        mv "staged-report" ".reports/${reportId}"
        ;;
    *) exit 97 ;;
esac
`,
    );
    renameSync(join(cwd, ".reports", reportId), join(cwd, "staged-report"));
    chmodSync(pnpm, 0o755);

    const gate = spawnSync(process.execPath, [ciScript.pathname, "gate"], {
        cwd,
        env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            GITHUB_ACTIONS: "false",
            GITHUB_EVENT_PATH: "",
            CI_UNIT_SHARDED: "",
            MIMIR_API_KEY: "",
        },
        encoding: "utf8",
    });
    assert.equal(gate.status, qualityExit, gate.stderr);

    const configDirectory = join(cwd, "config-only");
    mkdirSync(configDirectory);
    cpSync(join(cwd, "mimir.json"), join(configDirectory, "mimir.json"));
    const expectedArtifact = {
        name: "Expect Mimir results cache",
        conclusion: "success",
    };
    // GitHub copied this completed producer into attempt 2 of DSP run 47920107105.
    const originalBrowserJob = {
        id: 146980594984,
        name: "ci / browser-shard (1)",
        run_id: 123,
        run_attempt: 1,
        created_at: "2026-12-07T21:12:06Z",
        started_at: "2026-12-07T21:12:11Z",
        completed_at: "2026-12-07T21:13:43Z",
        runner_id: 1000000319,
        runner_name: "GitHub Actions 1000000319",
        steps: [
            {
                ...expectedArtifact,
                started_at: "2026-12-07T21:13:37Z",
                completed_at: "2026-12-07T21:13:37Z",
            },
        ],
    };
    const copiedBrowserJob = {
        ...originalBrowserJob,
        id: 146985106455,
        run_attempt: 2,
        created_at: "2026-12-07T21:18:38Z",
    };
    const originalGateJob = {
        id: 456,
        name: "ci / gate",
        run_id: 123,
        created_at: "2026-12-07T21:11:58Z",
        started_at: "2026-12-07T21:12:03Z",
        completed_at: "2026-12-07T21:12:53Z",
        runner_id: 1000000316,
        runner_name: "producer-runner",
        head_sha: "b".repeat(40),
        steps: [
            {
                ...expectedArtifact,
                started_at: "2026-12-07T21:12:48Z",
                completed_at: "2026-12-07T21:12:48Z",
            },
        ],
    };
    const rerunGateJob = {
        ...originalGateJob,
        id: 458,
        created_at: "2026-12-07T21:18:38Z",
        started_at: "2026-12-07T21:18:43Z",
        completed_at: "2026-12-07T21:19:33Z",
        steps: [
            {
                ...expectedArtifact,
                started_at: "2026-12-07T21:19:28Z",
                completed_at: "2026-12-07T21:19:28Z",
            },
        ],
    };
    const copiedGateJob = {
        ...originalGateJob,
        id: 460,
        created_at: rerunGateJob.created_at,
    };
    const originalDbJob = { ...originalGateJob, id: 457, name: "ci / db" };
    const currentDbJob = {
        ...originalDbJob,
        id: 459,
        created_at: rerunGateJob.created_at,
        steps: missingArchive
            ? originalDbJob.steps
            : [{ ...expectedArtifact, conclusion: "skipped" }],
    };
    const skippedMatrices = fullToStatic
        ? ["browser", "db", "unit"].map((kind, index) => ({
              id: 501 + index,
              name: `ci / (inputs.turbo-remote-cache && ...) && format('${kind}-shard ({0})', matrix.shard)`,
              run_id: 123,
              status: "completed",
              conclusion: "skipped",
          }))
        : [];
    const gateReran = rerunGate || fullToStatic;
    const gateId = gateReran ? rerunGateJob.id : originalGateJob.id;
    const gateAttempt = gateReran ? 2 : 1;
    const pushes = [];
    const jobAttempts = [];
    const downloads = [];
    const retryDelays = [];
    const listFailures = retryGitHub ? [503, 429, 502] : [];
    const key = "test-key-not-for-logs";
    const receiver = createServer((request, response) => {
        if (request.method === "GET") {
            if (
                request.url.startsWith(
                    "/repos/Dusk-Studio/DSP/actions/runs/123/attempts/2/jobs?",
                )
            ) {
                const status = listFailures.shift();
                if (status) return response.writeHead(status).end();
                jobAttempts.push(2);
                response.end(
                    JSON.stringify({
                        jobs: [
                            gateReran ? rerunGateJob : copiedGateJob,
                            ...(fullToStatic
                                ? skippedMatrices
                                : [copiedBrowserJob, currentDbJob]),
                            {
                                id: 789,
                                name: detached
                                    ? "ci / stage Mimir results"
                                    : "ci / Mimir / submit Mimir results",
                                conclusion: "skipped",
                                run_id: 123,
                            },
                        ],
                    }),
                );
            } else if (
                request.url.startsWith(
                    "/repos/Dusk-Studio/DSP/actions/runs/123/attempts/1/jobs?",
                )
            ) {
                jobAttempts.push(1);
                response.end(
                    JSON.stringify({
                        jobs: [
                            ...(fullToStatic ? [] : [originalDbJob]),
                            originalGateJob,
                            originalBrowserJob,
                            ...(fullToStatic
                                ? [
                                      {
                                          ...originalBrowserJob,
                                          id: 201,
                                          name: "ci / db-shard (1)",
                                      },
                                      {
                                          ...originalBrowserJob,
                                          id: 202,
                                          name: "ci / unit-shard (1)",
                                      },
                                  ]
                                : []),
                            {
                                id: 453,
                                name: "other-ci / unit-shard (1)",
                                run_id: 123,
                                steps: [expectedArtifact],
                            },
                        ],
                    }),
                );
            } else {
                response.writeHead(404).end();
            }
            return;
        }
        let body = "";
        request.setEncoding("utf8");
        request.on("data", (chunk) => {
            body += chunk;
        });
        request.on("end", () => {
            pushes.push({
                path: request.url,
                key: request.headers["x-api-key"],
                data: JSON.parse(body),
            });
            if (request.url === "/api/reports") {
                if (reportStatus === 200) {
                    response.writeHead(200).end('{"attachments":[]}');
                } else {
                    response.writeHead(reportStatus).end(
                        JSON.stringify({
                            error: `Report uses <invalid kind> (100%)\n${key}`,
                        }),
                    );
                }
            } else if (qualityExit && pushes.length === 1) {
                response.writeHead(503).end();
            } else {
                response.writeHead(204).end();
            }
        });
    });
    const previousSummary = process.env.GITHUB_STEP_SUMMARY;
    const summaryFile = join(cwd, "summary.md");
    writeFileSync(summaryFile, "");
    process.env.GITHUB_STEP_SUMMARY = unwritableSummary ? cwd : summaryFile;
    try {
        await new Promise((resolve) => receiver.listen(0, "127.0.0.1", resolve));
        const url = `http://127.0.0.1:${receiver.address().port}`;
        const options = {
            github: {
                api: url,
                token: "fake-github-token",
                repository: "Dusk-Studio/DSP",
                runId: 123,
                attempt: 2,
                detached,
                submissionJobId: detached ? 900 : 789,
                branch: "trusted-branch",
            },
            destination: { apiKey: key, url },
            dspPin: "a".repeat(40),
            waitForGitHubRetry: (delay) => retryDelays.push(delay),
            restore: async (name) => {
                downloads.push(name);
                if (name === `dsp-handoff-123-${gateAttempt}-mimir-${gateId}`)
                    return cwd;
                if (name === "dsp-handoff-123-1-mimir-146980594984")
                    return configDirectory;
                throw new Error("Cache not found");
            },
        };
        if (missingArchive || reportStatus !== 200) {
            await assert.rejects(
                submitMimirRun(options),
                /Mimir submission failed/u,
            );
        } else {
            await submitMimirRun(options);
        }
        if (replay) {
            await submitMimirRun(options);
        }
        assert.deepEqual(
            pushes.map(({ path }) => path),
            [
                "/api/sindri-results",
                ...(qualityExit ? ["/api/sindri-results"] : []),
                "/api/reports",
                ...(reportStatus === 503 ? ["/api/reports", "/api/reports"] : []),
                ...(replay ? ["/api/sindri-results", "/api/reports"] : []),
            ],
        );
        for (const push of pushes) {
            assert.equal(push.key, key);
            assert.ok(
                Schema.is(
                    push.path === "/api/reports" ? reportPush : sindriResultsPush,
                )(push.data),
            );
            assert.deepEqual(push.data.ci, {
                repository: "Dusk-Studio/DSP",
                runId: 123,
                attempt: gateAttempt,
                jobId: gateId,
                runnerName: "producer-runner",
                dspPin: "a".repeat(40),
            });
        }
        assert.deepEqual(pushes[0].data.results, result);
        assert.equal(pushes.at(-1).data.report.id, reportId);
        assert.equal(pushes.at(-1).data.cases[0].key, "determinism");
        assert.equal(pushes[0].data.branch, "trusted-branch");
        assert.equal(pushes[0].data.sha, "b".repeat(40));
        return {
            summary: readFileSync(summaryFile, "utf8"),
            reportId,
            pushes,
            retryDelays,
            jobAttempts,
            downloads,
        };
    } finally {
        if (previousSummary === undefined) delete process.env.GITHUB_STEP_SUMMARY;
        else process.env.GITHUB_STEP_SUMMARY = previousSummary;
        receiver.close();
    }
}

await test("failed quality leaves its result and unit reports for retries and archive replays", async () => {
    const { pushes, summary } = await runGate(2, { replay: true });
    assert.equal(summary, "");
    assert.equal(pushes[0].data.submissionId, pushes[1].data.submissionId);
    assert.equal(pushes[0].data.submissionId, pushes[3].data.submissionId);
});

await test("a rejected report warns with the HTTP status and API message", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const { reportId, summary } = await runGate(0, { reportStatus: 409 });
    const prefix = `Mimir: Report ${reportId} for GitHub job 456: HTTP 409: Mimir POST /api/reports: Report uses`;
    assert.deepEqual(
        warn.mock.calls.map(({ arguments: args }) => args),
        [[`::warning::${prefix} <invalid kind> (100%25) ***`]],
    );
    assert.equal(summary, `<p>${prefix} &lt;invalid kind&gt; (100%) ***</p>\n`);
});

await test("GitHub producer lookup retries transient HTTP errors", async (t) => {
    const log = t.mock.method(console, "log", () => {});
    const { retryDelays, summary } = await runGate(0, { retryGitHub: true });
    assert.deepEqual(retryDelays, [2_000, 5_000, 10_000]);
    assert.equal(summary, "");
    const messages = log.mock.calls.map(({ arguments: [message] }) => message);
    assert.ok(
        messages.includes(
            "Mimir cache dsp-handoff-123-1-mimir-456: 1 reports found, 1 accepted, Sindri accepted: yes",
        ),
    );
    assert.ok(
        messages.includes(
            "Mimir cache dsp-handoff-123-1-mimir-146980594984: 0 reports found, 0 accepted, Sindri accepted: no",
        ),
    );
    assert.ok(messages.includes("Mimir accepted 1 of 1 caches with results"));
});

await test("a rerun submits the replacement gate archive and uses the original archive for a copied job", async () => {
    const { pushes, summary, downloads, jobAttempts } = await runGate(0, {
        rerunGate: true,
    });
    assert.equal(summary, "");
    assert.deepEqual(jobAttempts, [2, 1]);
    assert.deepEqual(downloads, [
        "dsp-handoff-123-2-mimir-458",
        "dsp-handoff-123-1-mimir-146980594984",
    ]);
    assert.deepEqual(
        pushes.map(({ data }) => [data.ci.attempt, data.ci.jobId]),
        [
            [2, 458],
            [2, 458],
        ],
    );
});

await test("a partial rerun submits only current producers", async () => {
    const { summary, jobAttempts, downloads } = await runGate(0, {
        fullToStatic: true,
        detached: true,
    });
    assert.equal(summary, "");
    assert.deepEqual(jobAttempts, [2]);
    assert.deepEqual(downloads, ["dsp-handoff-123-2-mimir-458"]);
});

await test("exhausted report submission retries fail the run after logging archive results", async (t) => {
    const log = t.mock.method(console, "log", () => {});
    const { pushes, summary } = await runGate(0, { reportStatus: 503 });
    assert.match(summary, /HTTP 503/);
    assert.equal(pushes.filter(({ path }) => path === "/api/reports").length, 3);
    const messages = log.mock.calls.map(({ arguments: [message] }) => message);
    assert.ok(
        messages.includes(
            "Mimir cache dsp-handoff-123-1-mimir-456: 1 reports found, 0 accepted, Sindri accepted: yes",
        ),
    );
    assert.ok(messages.includes("Mimir accepted 0 of 1 caches with results"));
});

await test("a missing producer artifact warns and still delivers the healthy archive", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const { summary, pushes } = await runGate(2, { missingArchive: true });
    const message =
        "Mimir: Could not process cache dsp-handoff-123-1-mimir-457 for GitHub job 457: Cache not found";
    assert.deepEqual(
        warn.mock.calls.map(({ arguments: args }) => args),
        [[`::warning::${message}`]],
    );
    assert.equal(summary, `<p>${message}</p>\n`);
    assert.equal(pushes.at(-1).data.ci.jobId, 456);
});

await test("an unwritable summary does not stop delivery of later archives", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    const { pushes } = await runGate(2, {
        missingArchive: true,
        unwritableSummary: true,
    });
    assert.deepEqual(
        warn.mock.calls.map(({ arguments: args }) => args),
        [
            [
                "::warning::Mimir: Could not process cache dsp-handoff-123-1-mimir-457 for GitHub job 457: Cache not found",
            ],
            ["::warning::Mimir: Could not write job summary"],
        ],
    );
    assert.equal(pushes.at(-1).data.ci.jobId, 456);
});

await test("shard cache fan-in keeps healthy reports when another producer is missing", async (t) => {
    using workspace = mkdtempDisposableSync(join(tmpdir(), "dsp-fanin-"));
    const previous = process.env.RUNNER_TEMP;
    process.env.RUNNER_TEMP = workspace.path;
    const calls = [];
    t.mock.method(globalThis, "fetch", async () =>
        Response.json({
            jobs: [
                { id: 9, run_id: 123, name: "ci / browser" },
                { id: 10, run_id: 123, name: "ci / browser-shard (1)" },
                { id: 11, run_id: 123, name: "ci / browser-shard (2)" },
                { id: 12, run_id: 123, name: "other-ci / browser-shard (1)" },
            ],
        }),
    );
    t.mock.method(console, "error", () => {});
    try {
        await assert.rejects(
            restoreShardHandoffs(
                {
                    api: "https://github.example",
                    repository: "Dusk-Studio/dsp",
                    runId: 123,
                    attempt: 1,
                    consumerJobId: 9,
                },
                {
                    kind: "browser",
                    shards: [1, 2],
                    prefix: "browser-blob",
                    reportDirectory: "ci-reports/browser-blob",
                },
                async (key, paths) => {
                    calls.push([key, paths]);
                    if (key.endsWith("-1-10")) throw new Error("Cache not found");
                    const root = join(workspace.path, "restored");
                    mkdirSync(join(root, "ci-reports/browser-blob"), {
                        recursive: true,
                    });
                    writeFileSync(
                        join(root, "ci-reports/browser-blob/report.txt"),
                        "healthy",
                    );
                    return root;
                },
            ),
            /Failed to restore 1 shard handoff/u,
        );
        assert.deepEqual(calls, [
            ["dsp-handoff-123-1-browser-blob-1-10", "ci-reports/browser-blob/"],
            ["dsp-handoff-123-1-browser-blob-2-11", "ci-reports/browser-blob/"],
        ]);
        assert.equal(
            readFileSync(
                join(
                    workspace.path,
                    "dsp-shard-archives/browser-blob-2/report.txt",
                ),
                "utf8",
            ),
            "healthy",
        );
    } finally {
        if (previous === undefined) delete process.env.RUNNER_TEMP;
        else process.env.RUNNER_TEMP = previous;
    }
});

await test("artifact extraction confines ordinary files and rejects symlinks, traversal and absolute paths", () => {
    using workspace = mkdtempDisposableSync(join(tmpdir(), "dsp-cache-zip-"));
    const archive = join(workspace.path, "handoff.zip");
    const script = fileURLToPath(new URL("./ci-cache-zip.py", import.meta.url));
    for (const kind of ["file", "symlink", "traversal", "absolute", "device"]) {
        const destination = join(workspace.path, kind);
        mkdirSync(destination);
        execFileSync("python3", [
            "-I",
            "-c",
            `
import stat, sys, zipfile
archive, kind = sys.argv[1:]
with zipfile.ZipFile(archive, "w") as zf:
    name = ".reports/result.txt"
    if kind == "traversal": name = "../escape"
    if kind == "absolute": name = "/tmp/dsp-cache-escape"
    info = zipfile.ZipInfo(name)
    if kind == "symlink":
        info.external_attr = (stat.S_IFLNK | 0o777) << 16
        zf.writestr(info, "../../escape")
    elif kind == "device":
        info.external_attr = (stat.S_IFCHR | 0o600) << 16
        zf.writestr(info, "")
    else:
        info.external_attr = (stat.S_IFREG | 0o644) << 16
        zf.writestr(info, b"safe")
`,
            archive,
            kind,
        ]);
        const result = spawnSync(
            "python3",
            ["-I", script, archive, destination],
            {
                encoding: "utf8",
            },
        );
        if (kind === "file") {
            assert.equal(result.status, 0, result.stderr);
            assert.equal(
                readFileSync(join(destination, ".reports/result.txt"), "utf8"),
                "safe",
            );
        } else {
            assert.notEqual(result.status, 0);
            assert.match(result.stderr, /Unsafe artifact|rejected:/u);
        }
    }
});
