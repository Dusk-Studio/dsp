import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
    chmodSync,
    cpSync,
    existsSync,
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
import { mimirIngestOrigin, submitMimirRun } from "./ci-mimir.mjs";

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
            join(cwd, ".git/dsp-handoff-env/secrets.env"),
            [
                `TURBO_API='${api}'`,
                "TURBO_TEAM='fixture-team'",
                "TURBO_TOKEN='fixture-token'",
                "TURBO_REMOTE_CACHE_SIGNATURE_KEY='fixture-signing-key-with-32-bytes'",
                "UNRELATED_KEY='ignored-value'",
            ].join("\n"),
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

await test("Turbo cache defaults on and fork PRs run without cache OIDC", () => {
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
    assert.match(
        workflow,
        /^ {12}turbo-remote-cache:\n(?:^ {16}.*\n)*?^ {16}default: true$/mu,
    );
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
    for (const step of ["fetch-turbo-cache", "prepare-turbo-cache"]) {
        assert.match(
            job("gate"),
            new RegExp(
                String.raw`&${step}\n +name: [^\n]+\n +if: .*inputs\.turbo-remote-cache && endsWith\(github\.job, '-cache'\)`,
                "u",
            ),
        );
    }
    assert.doesNotMatch(workflow, /^ +secret-name:/mu);
    assert.equal(
        [...job("gate").matchAll(/uses: Infisical\/secrets-action@/gu)].length,
        2,
        "gate-steps uses one pre-test and one post-test Infisical OIDC call",
    );
    assert.match(
        job("gate"),
        /export-type: file\n {18}file-output-path: \/\.git\/dsp-cache-env\/secrets\.env/u,
    );
    assert.match(
        job("gate"),
        /export-type: file\n {18}file-output-path: \/\.git\/dsp-handoff-env\/secrets\.env/u,
    );
    for (const singleCallJob of ["tree-proof", "browser", "mimir-stage"]) {
        assert.equal(
            [...job(singleCallJob).matchAll(/uses: Infisical\/secrets-action@/gu)]
                .length,
            1,
            `${singleCallJob} uses a single Infisical OIDC call`,
        );
    }
});

await test("the opt-in browser build follows the plan and feeds both shard jobs", () => {
    const workflow = browserBuildWorkflow();
    const producer = workflow.job("plan");
    assert.match(producer, /^        needs: tree-proof$/mu);
    assert.match(
        producer,
        /^        runs-on: \$\{\{ inputs\.browser-runner \|\| inputs\.runner \}\}$/mu,
    );
    assert.match(
        producer,
        /run: \$\{\{ inputs\.package-manager == 'bun' && 'bun install --frozen-lockfile' \|\| 'pnpm install --frozen-lockfile' \}\}/u,
    );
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
            shard.indexOf("Run ci:browser"),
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

await test("browser merge requires successful setup and shards", () => {
    const browser = browserBuildWorkflow().job("browser");
    const merge = browser.match(
        /- name: Merge browser reports\n +if: \$\{\{ (.*) \}\}/u,
    )?.[1];
    const verdict = browser.match(
        /- name: Require every browser shard to pass\n +if: \$\{\{ (.*) \}\}/u,
    )?.[1];
    const checkout = browser.match(
        /- name: Check out for browser report merge\n +if: \$\{\{ (.*) \}\}/u,
    )?.[1];
    assert.ok(merge && verdict && checkout);
    for (const [setup, result, dir, replayed, shouldMerge, shouldFail] of [
        [false, "failure", "reports", false, false, true],
        [false, "success", "reports", false, false, false],
        [true, "failure", "reports", false, false, true],
        [true, "success", "reports", false, true, false],
        [true, "success", "reports", true, false, false],
        [true, "success", "", false, false, false],
        [true, "skipped", "", false, false, false],
    ]) {
        const context = {
            success: () => setup,
            cancelled: () => false,
            env: {
                DSP_CI_REPORT_DIR: dir,
                DSP_CI_SHARD_RESULT: result,
                DSP_CI_BROWSER_ALL_REPLAYED: String(replayed),
            },
        };
        assert.equal(setup && runInNewContext(checkout, context), shouldMerge);
        assert.equal(runInNewContext(verdict, context), shouldFail);
        assert.equal(runInNewContext(merge, context), shouldMerge);
    }
});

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

function ciJobConditions() {
    const source = readFileSync(
        new URL("../.github/workflows/reusable-ci.yml", import.meta.url),
        "utf8",
    );
    const job = (name) =>
        source.match(
            new RegExp(`^ {4}${name}:\\n(?:^ {8}.*\\n|^\\n)*`, "m"),
        )?.[0] ?? "";
    const evaluate = (
        name,
        field,
        inputs,
        needs,
        github = { event_name: "push", event: { pull_request: {} } },
    ) => {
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
                github,
                cancelled: () => false,
                always: () => true,
                contains: (list, value) => list.includes(value),
            },
            { timeout: 1000 },
        );
    };
    return { source, job, evaluate };
}

await test("Check rejects a missing, skipped or cancelled job even when its fan-in claims success", () => {
    const { source, job, evaluate } = ciJobConditions();
    const check = job("check");
    const script = check.match(/script: \|\n((?:^ {22}.*\n|^\n)+)/mu)?.[1];
    assert.ok(script);
    assert.match(check, /if: \$\{\{ always\(\) && !inputs\.mimir-run-id \}\}/u);
    assert.match(check, /if: \$\{\{ cancelled\(\) \}\}\n +run: exit 1/u);
    const needs = check.match(/needs:\s*\[([^\]]+)\]/u)?.[1].match(/[\w-]+/gu);
    assert.ok(needs);
    const optional = ["mark-tree", "check", "mimir-stage", "submit-mimir"];
    const jobs = [...source.split("\njobs:\n")[1].matchAll(/^ {4}([\w-]+):$/gmu)];
    assert.deepEqual(
        new Set(needs),
        new Set(jobs.map(([, id]) => id).filter((id) => !optional.includes(id))),
    );
    for (const [event, settings, outputs] of [
        ["pull_request", { "separate-pr-metadata": true }],
        ["pull_request", { "tool-mode": true }],
        [
            "pull_request",
            { "browser-selection": "empty", "db-selection": "empty" },
        ],
        ["pull_request", { "browser-build-command": "build", "db-shards": 2 }],
        ["fork", { "browser-plan-command": "plan", "db-shards": 2 }],
        ["fork", {}],
        ["draft", {}],
        ["push", { "main-tree-skip": true, "db-selection": "empty" }],
        ["push", { "main-tree-skip": true }, { reused: "true" }],
        ["pull_request", {}, { "docs-only": "true" }],
    ]) {
        const github = {
            event_name: event === "push" ? "push" : "pull_request",
            repository: "org/product",
            event: {
                pull_request: {
                    draft: event === "draft",
                    head: {
                        repo: {
                            full_name:
                                event === "fork" ? "fork/product" : "org/product",
                        },
                    },
                },
            },
        };
        const inputs = {
            "browser-plan-command": "",
            "browser-build-command": "",
            "turbo-remote-cache": true,
            "db-shards": 1,
            "skip-docs-only": true,
            ...settings,
        };
        const results = {
            "tree-proof": {
                result: "success",
                outputs: {
                    "runners-valid": "true",
                    "unit-shards": "[1]",
                    "browser-shards": "[1]",
                    "db-shards": "[1,2]",
                    ...outputs,
                },
            },
        };
        for (const name of needs) {
            if (name === "tree-proof") continue;
            results[name] = {
                result: evaluate(name, "if", inputs, results, github)
                    ? "success"
                    : "skipped",
            };
        }
        const failures = () => {
            const errors = [];
            runInNewContext(script, {
                context: { eventName: github.event_name, payload: github.event },
                process: {
                    env: {
                        GITHUB_REPOSITORY: github.repository,
                        RESULTS: JSON.stringify(results),
                        SETTINGS: JSON.stringify(inputs),
                    },
                },
                core: { setFailed: (message) => errors.push(message) },
            });
            return errors;
        };
        assert.deepEqual(failures(), [], event);
        for (const [name, status] of Object.entries(results)) {
            if (status.result !== "success") continue;
            for (const result of ["skipped", "failure", "cancelled", undefined]) {
                status.result = result;
                assert.ok(
                    failures().length,
                    `${event} accepted ${name} with ${result}`,
                );
            }
            status.result = "success";
        }
    }
});

await test("Mimir can lose its upload without excusing a missing shard", () => {
    const { job } = ciJobConditions();
    const gate = job("gate");
    const policy = gate.match(
        /continue-on-error: &mimir-only \$\{\{ (.+) \}\}/u,
    )?.[1];
    assert.ok(policy);
    assert.match(
        gate,
        /&fetch-handoff-credentials\n(?:^ {14}.*\n)*?^ +continue-on-error: \*mimir-only$/mu,
    );
    for (const name of [
        "gate-cache",
        "db-cache",
        "unit-shard-cache",
        "db-shard-cache",
        "browser-shard-cache",
    ]) {
        assert.equal(
            runInNewContext(policy, { github: { job: name } }),
            !name.includes("shard"),
            name,
        );
    }
    assert.match(gate, /id: upload-mimir\n +if: .*\n +continue-on-error: true/u);
    assert.match(
        job("tree-proof"),
        /id: upload-proof\n +if: .*\n +continue-on-error: true/u,
    );
});

await test("PR cache routing, skipped shards and rejected push proofs", () => {
    const { source, evaluate } = ciJobConditions();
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
                "runners-valid": "true",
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
    const pr = {
        event_name: "pull_request",
        repository: "org/product",
        event: {
            pull_request: {
                draft: false,
                head: { repo: { full_name: "org/product" } },
            },
        },
    };
    for (const enabled of [true, false]) {
        const build = {
            ...inputs,
            "browser-selection": "selected",
            "browser-build-command": "pnpm ci:browser:build",
            "turbo-remote-cache": enabled,
        };
        assert.equal(evaluate("plan-cache", "if", build, needs, pr), enabled);
        assert.equal(evaluate("plan", "if", build, needs, pr), !enabled);
    }
    for (const name of ["browser", "db", "unit"]) {
        for (const result of ["success", "failure"]) {
            const shards = {
                [name + "-shard"]: { result: "skipped" },
                [name + "-shard-cache"]: { result },
            };
            assert.equal(
                evaluate(name, "DSP_CI_SHARD_RESULT", inputs, shards, pr),
                result,
            );
        }
    }
    for (const name of ["browser", "db"]) {
        assert.equal(evaluate(name, "if", inputs, needs, pr), true);
        assert.equal(evaluate(name, "DSP_CI_REPORT_DIR", inputs, needs, pr), "");
    }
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
    for (const [cached, plain, command, expected] of [
        ["skipped", "success", "", ""],
        ["success", "skipped", "", ""],
        ["skipped", "failure", "", "true"],
        ["failure", "skipped", "", "true"],
        ["success", "skipped", "node merge.mjs", "true"],
    ]) {
        assert.equal(
            evaluate(
                "browser",
                "DSP_CI_AGGREGATE_ONLY",
                {
                    ...inputs,
                    "browser-selection": "selected",
                    "browser-merge-command": command,
                },
                {
                    ...needs,
                    "browser-shard-cache": { result: cached },
                    "browser-shard": { result: plain },
                },
            ),
            expected,
        );
    }
    assert.equal(evaluate("db", "if", inputs, needs), true, "db");
    assert.equal(
        evaluate("db", "DSP_CI_REPORT_DIR", inputs, needs),
        "ci-reports/db",
    );
    for (const name of [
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
    assert.ok(
        workflow.includes(
            "export-type: file\n                  file-output-path: /.git/dsp-cache-env/secrets.env",
        ),
    );
    writeFileSync(
        join(secrets, "secrets.env"),
        Object.entries(values)
            .map(([key, value]) => `${key}='${value}'`)
            .join("\n"),
    );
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
        .replace(
            /\$\{\{ inputs\.package-manager == 'bun' && inputs\.node-version == '' \}\}/gu,
            "false",
        )
        .replace(/\$\{\{ inputs\.package-manager \}\}/gu, "pnpm")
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

await test("prepare rejects invalid labels before dispatch, including Mimir-only calls", () => {
    const workflow = browserBuildWorkflow();
    const prepare = workflow.job("tree-proof");
    assert.doesNotMatch(prepare, /^ {8}if:/mu);
    assert.match(prepare, /^ {8}runs-on: blacksmith-4vcpu-ubuntu-2404-arm$/mu);
    assert.match(
        prepare,
        /runners-valid: \$\{\{ steps\.runners\.outputs\.valid \}\}/u,
    );
    const script = workflow.script("tree-proof", "Validate Blacksmith runners");
    const labels = [
        ...prepare.matchAll(
            /^ +([A-Z_]+): \$\{\{ inputs\.([\w-]*runner) \}\}$/gmu,
        ),
    ];
    assert.equal(labels.length, 6);
    using workspace = mkdtempDisposableSync(join(tmpdir(), "dsp-runner-"));
    const output = join(workspace.path, "outputs");
    const run = (overrides = {}) => {
        writeFileSync(output, "");
        return spawnSync("bash", ["-eo", "pipefail", "-c", script], {
            env: {
                GITHUB_OUTPUT: output,
                CI_RUNNER: "blacksmith-8vcpu-ubuntu-2404-arm",
                CI_LIGHT_RUNNER: "blacksmith-4vcpu-ubuntu-2404-arm",
                CI_PACKAGE_MANAGER: "pnpm",
                CI_BUN_VERSION: "",
                CI_NODE_VERSION: "",
                ...overrides,
            },
            encoding: "utf8",
        });
    };
    assert.equal(run().status, 0);
    assert.equal(readFileSync(output, "utf8"), "valid=true\n");
    assert.equal(run({ CI_PACKAGE_MANAGER: "bun" }).status, 0);
    assert.equal(
        run({ CI_PACKAGE_MANAGER: "bun", CI_BUN_VERSION: "1.5.0" }).status,
        0,
    );
    assert.equal(
        run({
            CI_PACKAGE_MANAGER: "bun",
            CI_BUN_VERSION: "1.5.0",
            CI_NODE_VERSION: "26",
        }).status,
        0,
    );
    {
        const result = run({
            CI_PACKAGE_MANAGER: "pnpm",
            CI_NODE_VERSION: "26",
        });
        assert.equal(result.status, 1);
        assert.ok(
            result.stdout.includes(
                "::error::Input node-version is only supported when package-manager is bun.",
            ),
        );
        assert.equal(readFileSync(output, "utf8"), "");
    }
    for (const badNode of ["26 ", "26\n24", "\t26"]) {
        const result = run({
            CI_PACKAGE_MANAGER: "bun",
            CI_NODE_VERSION: badNode,
        });
        assert.equal(result.status, 1, `node-version=${JSON.stringify(badNode)}`);
        assert.ok(
            result.stdout.includes(
                "::error::Input node-version must not contain whitespace.",
            ),
        );
        assert.equal(readFileSync(output, "utf8"), "");
    }
    for (const badPm of ["", "npm", "yarn", "pnpm\nbun", " bun"]) {
        const result = run({ CI_PACKAGE_MANAGER: badPm });
        assert.equal(
            result.status,
            1,
            `package-manager=${JSON.stringify(badPm)}`,
        );
        assert.ok(
            result.stdout.includes(
                "::error::Input package-manager must be pnpm or bun.",
            ),
        );
        assert.equal(readFileSync(output, "utf8"), "");
    }
    for (const badVersion of ["1.5.0 ", "1.5.0\n2.0.0", "\t1.5.0"]) {
        const result = run({
            CI_PACKAGE_MANAGER: "bun",
            CI_BUN_VERSION: badVersion,
        });
        assert.equal(
            result.status,
            1,
            `bun-version=${JSON.stringify(badVersion)}`,
        );
        assert.ok(
            result.stdout.includes(
                "::error::Input bun-version must not contain whitespace.",
            ),
        );
        assert.equal(readFileSync(output, "utf8"), "");
    }
    for (const [, variable, input] of labels) {
        assert.equal(
            run({ [variable]: "blacksmith-2vcpu-ubuntu-2404" }).status,
            0,
        );
        const invalid = [
            "ubuntu-latest",
            "self-hosted",
            "blacksmith-",
            "blacksmith-x\nother",
        ];
        if (input === "runner" || input === "light-runner") invalid.push("");
        for (const value of invalid) {
            const result = run({ [variable]: value });
            assert.equal(result.status, 1, input);
            assert.ok(
                result.stdout.includes("::error::Input " + input + " must"),
            );
            assert.equal(readFileSync(output, "utf8"), "");
        }
    }
    const source = readFileSync(
        new URL("../.github/workflows/reusable-ci.yml", import.meta.url),
        "utf8",
    );
    for (const [, name] of source
        .split("\njobs:\n")[1]
        .matchAll(/^ {4}([\w-]+):$/gmu)) {
        if (name === "tree-proof") continue;
        const job = workflow.job(name);
        if (name === "check") {
            assert.match(
                job,
                /^ {8}runs-on: blacksmith-4vcpu-ubuntu-2404-arm$/mu,
            );
            continue;
        }
        if (name === "pr-metadata") {
            assert.match(
                job,
                /^ {8}uses: \.\/\.github\/workflows\/pr-metadata\.yml$/mu,
            );
            continue;
        }
        assert.match(job, /^ {8}needs:([ \n]|\[)+tree-proof\b/mu, name);
        assert.match(
            job,
            /^ {8}if: (?:>-\n +)?\$\{\{ (?:always\(\)|!cancelled\(\)) && needs\.tree-proof\.outputs\.runners-valid == 'true' &&/mu,
            name,
        );
    }
});

await test("DSP uses Blacksmith ARM by default and respects reusable runner inputs", () => {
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
        "blacksmith-4vcpu-ubuntu-2404-arm",
        "${{ inputs.light-runner }}",
        "${{ inputs.gate-runner || inputs.runner }}",
        "${{ inputs.unit-runner || inputs.runner }}",
        "${{ inputs.db-runner || inputs.runner }}",
        "${{ inputs.browser-runner || inputs.runner }}",
        "${{ (inputs.db-shards != 1 || (!(github.event_name == 'push' && inputs.main-tree-skip) && inputs.db-selection == 'empty') || needs.db-cache.result != 'skipped') && inputs.light-runner || inputs.db-runner || inputs.runner }}",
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
        /uses: \.\/\.github\/workflows\/submit-mimir\.yml\n {8}with:\n {12}runner: \$\{\{ inputs\.light-runner \}\}/u,
    );
    assert.match(
        read("reusable-ci"),
        /light-runner:\n +description: [^\n]+\n +type: string\n +default: blacksmith-4vcpu-ubuntu-2404-arm$/mu,
    );
    for (const caller of ["ci", "mimir"]) {
        assert.match(
            read(caller),
            /^ +runner: blacksmith-4vcpu-ubuntu-2404-arm$/mu,
        );
    }
    const sizeRunners = runners(read("pr-size"));
    assert.ok(sizeRunners.length);
    for (const label of sizeRunners) {
        assert.equal(label, "blacksmith-4vcpu-ubuntu-2404-arm");
    }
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

await test("Mimir checks the workflow source and ingest origin before fetching the key", () => {
    const workflow = readFileSync(
        new URL("../.github/workflows/submit-mimir.yml", import.meta.url),
        "utf8",
    );
    const validation = workflow.match(
        /Validate trusted submission source and destination[^]*?run: \|\n((?:^ {18}.*\n)+)/mu,
    );
    assert.ok(validation);
    assert.ok(validation.index < workflow.indexOf("Fetch Mimir ingest key"));
    const origin = "https://mimir.infuturistic.com";
    assert.equal(mimirIngestOrigin, origin);
    for (const [repository, url, expected] of [
        ["Dusk-Studio/dsp", "", 0],
        ["Dusk-Studio/dsp", origin, 0],
        ["Dusk-Studio/dsp", `${origin}/`, 0],
        ["Dusk-Studio/dsp", "https://mimir.emetaline.com", 1],
        ["Dusk-Studio/dsp", `${origin}.example.org`, 1],
        ["Dusk-Studio/dsp", `${origin}/path`, 1],
        ["someone-else/dsp", origin, 1],
    ]) {
        const result = spawnSync(
            "bash",
            ["-eo", "pipefail", "-c", validation[1]],
            {
                env: {
                    ...process.env,
                    DSP_REPOSITORY: repository,
                    DSP_SHA: "a".repeat(40),
                    MIMIR_URL: url,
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

await test("reusable-ci supports bun package-manager alongside pnpm default", () => {
    const source = readFileSync(
        new URL("../.github/workflows/reusable-ci.yml", import.meta.url),
        "utf8",
    );
    const workflow = browserBuildWorkflow();

    // Inputs default to pnpm and empty bun-version.
    assert.match(
        source,
        /^ {12}package-manager:\n {16}description: Package manager for caller jobs \(pnpm or bun\)\n {16}type: string\n {16}default: pnpm$/mu,
    );
    assert.match(
        source,
        /^ {12}bun-version:\n {16}description: Optional Bun version override for oven-sh\/setup-bun\n {16}type: string\n {16}default: ""$/mu,
    );
    assert.match(
        source,
        /^ {12}node-version:\n {16}description: Optional Node\.js version to install in bun mode for Node-only tools such as Vitest forks pool\n {16}type: string\n {16}default: ""$/mu,
    );

    // Setup anchors gate pnpm/node/pnpm-store on pnpm mode and configure setup-bun + cache-bun.
    const gate = workflow.job("gate");
    assert.match(
        gate,
        /- &setup-pnpm\n {14}if: \$\{\{ env\.DSP_CI_AGGREGATE_ONLY != 'true' && inputs\.package-manager == 'pnpm' \}\}/u,
    );
    assert.match(
        gate,
        /- &setup-node\n {14}if: \$\{\{ env\.DSP_CI_AGGREGATE_ONLY != 'true' && inputs\.package-manager == 'pnpm' \}\}/u,
    );
    assert.match(
        gate,
        /- &setup-bun-node\n {14}if: \$\{\{ env\.DSP_CI_AGGREGATE_ONLY != 'true' && inputs\.package-manager == 'bun' && inputs\.node-version != '' \}\}\n {14}uses: actions\/setup-node@[0-9a-f]{40} # v7\n {14}with:\n {18}node-version: \$\{\{ inputs\.node-version \}\}\n {18}package-manager-cache: false/u,
    );
    assert.match(
        gate,
        /- &check-pnpm-store\n {14}if: \$\{\{ env\.DSP_CI_AGGREGATE_ONLY != 'true' && inputs\.package-manager == 'pnpm' \}\}/u,
    );
    const bunVersionFileExpr = gate.match(
        /- &setup-bun\n {14}if: \$\{\{ env\.DSP_CI_AGGREGATE_ONLY != 'true' \}\}\n {14}uses: oven-sh\/setup-bun@[0-9a-f]{40} # v2\n {14}with:\n {18}bun-version: \$\{\{ inputs\.bun-version \}\}\n {18}bun-version-file: \$\{\{ (.*) \}\}/u,
    )?.[1];
    assert.ok(bunVersionFileExpr, "setup-bun anchor");
    const evalExpr = (expr, inputs) =>
        runInNewContext(
            expr.replace(
                /\binputs\.([\w-]+)/gu,
                (_, key) => `inputs[${JSON.stringify(key)}]`,
            ),
            { inputs },
        );
    assert.equal(
        evalExpr(bunVersionFileExpr, {
            "package-manager": "pnpm",
            "bun-version": "",
        }),
        "",
    );
    assert.equal(
        evalExpr(bunVersionFileExpr, {
            "package-manager": "bun",
            "bun-version": "",
        }),
        "package.json",
    );
    assert.equal(
        evalExpr(bunVersionFileExpr, {
            "package-manager": "bun",
            "bun-version": "1.5.0",
        }),
        "",
    );
    assert.equal(
        evalExpr(bunVersionFileExpr, {
            "package-manager": "pnpm",
            "bun-version": "1.5.0",
        }),
        "",
    );
    assert.match(
        gate,
        /- &cache-bun\n {14}if: \$\{\{ env\.DSP_CI_AGGREGATE_ONLY != 'true' && inputs\.package-manager == 'bun' \}\}\n {14}uses: actions\/cache@[0-9a-f]{40} # v5\.1\.0\n {14}with:\n {18}path: ~\/\.bun\/install\/cache\n {18}key: \$\{\{ runner\.os \}\}-\$\{\{ runner\.arch \}\}-bun-\$\{\{ hashFiles\('bun\.lock'\) \}\}\n {18}restore-keys: \$\{\{ runner\.os \}\}-\$\{\{ runner\.arch \}\}-bun-/u,
    );

    // Every job using *setup-bun also attaches *cache-bun right after it.
    for (const jobName of [
        "plan",
        "browser-shard",
        "unit-shard",
        "db-shard",
        "db",
        "db-cache",
    ]) {
        assert.match(
            workflow.job(jobName),
            /- \*setup-node\n {12}- \*setup-bun-node\n {12}- \*setup-bun\n {12}- \*cache-bun/u,
            `${jobName} includes *setup-bun-node and *cache-bun alongside *setup-bun`,
        );
    }
    // Browser merge checks out shallow with submodules (needed for pnpm workspace installs)
    // and only installs Bun when package-manager is bun.
    const browserJob = workflow.job("browser");
    assert.match(
        browserJob,
        /- \*setup-node\n {12}- \*setup-bun-node\n {12}- name: Set up Bun\n {14}if: \$\{\{ env\.DSP_CI_AGGREGATE_ONLY != 'true' && inputs\.package-manager == 'bun' \}\}\n {14}uses: oven-sh\/setup-bun@[0-9a-f]{40} # v2\n {14}with:\n {18}bun-version: \$\{\{ inputs\.bun-version \}\}\n {18}bun-version-file: \$\{\{ inputs\.bun-version == '' && 'package\.json' \|\| '' \}\}\n {12}- \*cache-bun/u,
    );
    for (const [label, jobName, pattern, expectedPnpm, expectedBun] of [
        [
            "tool-mode install",
            "gate",
            /- name: Install tool dependencies\n(?: {14}.*\n)*? {14}run: \$\{\{ (.*) \}\}/u,
            "pnpm install --frozen-lockfile",
            "bun install --frozen-lockfile",
        ],
        [
            "uncached tool-mode ci:db",
            "gate",
            /- name: Run ci:db\n {14}run: \$\{\{ (.*) \}\}/u,
            "pnpm ci:db",
            "bun run ci:db",
        ],
        [
            "plan install",
            "plan",
            /- name: Install dependencies\n {14}run: \$\{\{ (.*) \}\}/u,
            "pnpm install --frozen-lockfile",
            "bun install --frozen-lockfile",
        ],
    ]) {
        const expr = workflow.job(jobName).match(pattern)?.[1];
        assert.ok(expr, label);
        assert.equal(
            evalExpr(expr, { "package-manager": "pnpm" }),
            expectedPnpm,
            `${label} (pnpm)`,
        );
        assert.equal(
            evalExpr(expr, { "package-manager": "bun" }),
            expectedBun,
            `${label} (bun)`,
        );
    }
});

await test("run-ci-stage dispatches bun commands and omits node from runtime fingerprint in bun mode", () => {
    const workflow = readFileSync(
        new URL("../.github/workflows/reusable-ci.yml", import.meta.url),
        "utf8",
    );
    const rawScript = workflow.match(
        /^ {14}run: &run-ci-stage \|\n((?:^ {18}.*\n)+)/mu,
    )?.[1];
    assert.ok(rawScript);
    const bunScript = rawScript
        .replace(/^ {18}/gmu, "")
        .replace(
            /\$\{\{ (?:inputs\.turbo-remote-cache && )?endsWith\(github\.job, '-cache'\) \}\}/gu,
            "true",
        )
        .replace(
            /\$\{\{ inputs\.package-manager == 'bun' && inputs\.node-version == '' \}\}/gu,
            "true",
        )
        .replace(/\$\{\{ inputs\.package-manager \}\}/gu, "bun")
        .replace(/\$\{\{ job\.services\.(postgres|redis)\.id \}\}/gu, "");

    using workspace = mkdtempDisposableSync(join(tmpdir(), "dsp-bun-stage-"));
    const cwd = workspace.path;
    const bin = join(cwd, "bin");
    mkdirSync(bin);
    const callsLog = join(cwd, "calls.log");
    writeFileSync(
        join(bin, "bun"),
        `#!/bin/sh
if [ "$1" = "--version" ]; then
    echo "1.5.0-fixture"
    exit 0
fi
printf '%s|%s\\n' "$*" "\${DSP_CI_TEST_RUNTIME:-}" >> ${JSON.stringify(callsLog)}
`,
        { mode: 0o755 },
    );
    // Deliberately provide a failing node & pnpm shim so any accidental invocation fails the test.
    for (const forbidden of ["node", "pnpm"]) {
        writeFileSync(
            join(bin, forbidden),
            `#!/bin/sh\necho "forbidden ${forbidden} called" >&2\nexit 99\n`,
            { mode: 0o755 },
        );
    }

    const setupCacheEnv = () => {
        const secrets = join(cwd, ".git/dsp-cache-env");
        mkdirSync(secrets, { recursive: true });
        writeFileSync(
            join(secrets, "secrets.env"),
            Object.entries({
                TURBO_API: "https://cache.example",
                TURBO_TEAM: "team-fixture",
                TURBO_TOKEN: "token-fixture",
                TURBO_REMOTE_CACHE_SIGNATURE_KEY:
                    "fixture-signing-key-with-32-bytes",
            })
                .map(([key, value]) => `${key}='${value}'`)
                .join("\n"),
        );
    };

    const runStage = (stage, cachedToolMode = "") => {
        setupCacheEnv();
        writeFileSync(callsLog, "");
        const result = spawnSync("bash", ["-eo", "pipefail", "-c", bunScript], {
            cwd,
            env: {
                ...process.env,
                PATH: `${bin}:${process.env.PATH}`,
                GITHUB_WORKSPACE: cwd,
                DSP_CI_TEST_STAGE: stage,
                DSP_CI_CACHED_TOOL_MODE: cachedToolMode,
                RUNNER_OS: "Linux",
                RUNNER_ARCH: "ARM64",
            },
            encoding: "utf8",
        });
        assert.equal(result.status, 0, result.stderr);
        return readFileSync(callsLog, "utf8").trim().split("\n");
    };

    for (const stage of ["gate", "unit", "db", "browser"]) {
        const lines = runStage(stage);
        assert.equal(lines.length, 1);
        const [args, runtime] = lines[0].split("|");
        assert.equal(args, `run ci:${stage}`);
        assert.match(runtime, /^Linux\/ARM64\/.+\/1\.5\.0-fixture$/u);
        assert.doesNotMatch(runtime, /v\d+\.\d+\.\d+/u);
    }

    const toolLines = runStage("gate", "true");
    assert.deepEqual(
        toolLines.map((line) => line.split("|")[0]),
        ["run ci:gate", "run ci:db"],
    );

    // When a Bun caller opts into node-version, runtime includes node --version too.
    const bunWithNodeScript = rawScript
        .replace(/^ {18}/gmu, "")
        .replace(
            /\$\{\{ (?:inputs\.turbo-remote-cache && )?endsWith\(github\.job, '-cache'\) \}\}/gu,
            "true",
        )
        .replace(
            /\$\{\{ inputs\.package-manager == 'bun' && inputs\.node-version == '' \}\}/gu,
            "false",
        )
        .replace(/\$\{\{ inputs\.package-manager \}\}/gu, "bun")
        .replace(/\$\{\{ job\.services\.(postgres|redis)\.id \}\}/gu, "");
    writeFileSync(
        join(bin, "node"),
        '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "v26.5.0-fixture"; exit 0; fi\nexit 99\n',
        { mode: 0o755 },
    );
    setupCacheEnv();
    writeFileSync(callsLog, "");
    const withNode = spawnSync(
        "bash",
        ["-eo", "pipefail", "-c", bunWithNodeScript],
        {
            cwd,
            env: {
                ...process.env,
                PATH: `${bin}:${process.env.PATH}`,
                GITHUB_WORKSPACE: cwd,
                DSP_CI_TEST_STAGE: "db",
                RUNNER_OS: "Linux",
                RUNNER_ARCH: "ARM64",
            },
            encoding: "utf8",
        },
    );
    assert.equal(withNode.status, 0, withNode.stderr);
    const [dbArgs, dbRuntime] = readFileSync(callsLog, "utf8").trim().split("|");
    assert.equal(dbArgs, "run ci:db");
    assert.match(
        dbRuntime,
        /^Linux\/ARM64\/.+\/v26\.5\.0-fixture\/1\.5\.0-fixture$/u,
    );
});

await test("browser build symlink validation runs under bun without node on PATH", () => {
    const workflow = browserBuildWorkflow();
    const producer = workflow
        .script("plan", "Build and package browser outputs")
        .replace(/\$\{\{ inputs\.package-manager \}\}/gu, "bun");
    using workspace = mkdtempDisposableSync(
        join(tmpdir(), "dsp-bun-browser-build-"),
    );
    const cwd = workspace.path;
    const bin = join(cwd, "bin");
    mkdirSync(bin);
    writeFileSync(
        join(bin, "node"),
        '#!/bin/sh\necho "forbidden node called" >&2\nexit 99\n',
        { mode: 0o755 },
    );
    const git = (...args) =>
        execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    git("init", "--quiet");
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
    const env = {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        RUNNER_TEMP: cwd,
        GITHUB_RUN_ID: "42",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_OUTPUT: join(cwd, "output"),
        BUILD_PATHS: "apps/app/build/\napps/app/alias\napps/app/generated/\n",
        PRODUCER_JOB_ID: "456",
        BUILD_COMMAND: `mkdir -p apps/app/build apps/app/generated
            printf '<h1>Bun build</h1>\\n' > apps/app/generated/index.html
            ln -sfn generated apps/app/alias`,
    };
    const run = (overrides = {}) =>
        spawnSync("bash", ["-eo", "pipefail", "-c", producer], {
            cwd,
            env: { ...env, ...overrides },
            encoding: "utf8",
        });

    const ok = run();
    assert.equal(ok.status, 0, ok.stderr);
    const missingTarget = run({ BUILD_PATHS: "apps/app/alias" });
    assert.equal(missingTarget.status, 1);
    assert.match(
        missingTarget.stderr,
        /"apps\/app\/alias" needs "apps\/app\/generated"/u,
    );
});

await test("Resolve Playwright cache key parses bun.lock JSONC under bun without node or pnpm", () => {
    const workflow = browserBuildWorkflow();
    const raw = workflow.script("browser-shard", "Resolve Playwright cache key");
    const bunScript = raw.replace(/\$\{\{ inputs\.package-manager \}\}/gu, "bun");
    const pnpmScript = raw.replace(
        /\$\{\{ inputs\.package-manager \}\}/gu,
        "pnpm",
    );

    using workspace = mkdtempDisposableSync(join(tmpdir(), "dsp-pw-cache-"));
    const cwd = workspace.path;
    const bin = join(cwd, "bin");
    mkdirSync(bin);
    for (const forbidden of ["node", "pnpm"]) {
        writeFileSync(
            join(bin, forbidden),
            `#!/bin/sh\necho "forbidden ${forbidden} called" >&2\nexit 99\n`,
            { mode: 0o755 },
        );
    }
    const output = join(cwd, "output");
    const runScript = (script, dir) => {
        writeFileSync(output, "");
        const result = spawnSync("bash", ["-eo", "pipefail", "-c", script], {
            cwd: dir,
            env: {
                ...process.env,
                PATH: `${bin}:${process.env.PATH}`,
                GITHUB_OUTPUT: output,
                RUNNER_OS: "Linux",
                RUNNER_ARCH: "ARM64",
            },
            encoding: "utf8",
        });
        assert.equal(result.status, 0, result.stderr);
        return {
            stdout: result.stdout,
            output: readFileSync(output, "utf8").trim(),
        };
    };

    // Single locked version with JSONC comments, trailing commas, sibling packages, and nested duplicate.
    const singleDir = join(cwd, "single");
    mkdirSync(singleDir);
    writeFileSync(
        join(singleDir, "bun.lock"),
        `{
  // Bun lockfile fixture
  "lockfileVersion": 1,
  "packages": {
    "playwright": ["playwright@1.58.2", "", { "dependencies": { "playwright-core": "1.58.2" } }, "sha512-aaa",],
    "apps/web/playwright": ["playwright@1.58.2", "", {}, "sha512-aaa"],
    "playwright-core": ["playwright-core@1.58.2", "", {}, "sha512-bbb"],
    "@playwright/test": ["@playwright/test@1.58.2", "", {}, "sha512-ccc"],
  },
}
`,
    );
    const single = runScript(bunScript, singleDir);
    assert.match(single.output, /^key=playwright-Linux-ARM64-.+-1\.58\.2$/u);

    // Multiple distinct Playwright versions -> skip cache.
    const multiDir = join(cwd, "multi");
    mkdirSync(multiDir);
    writeFileSync(
        join(multiDir, "bun.lock"),
        `{
  "lockfileVersion": 1,
  "packages": {
    "playwright": ["playwright@1.58.2", "", {}, "sha512-aaa"],
    "apps/legacy/playwright": ["playwright@1.57.0", "", {}, "sha512-ddd"],
  },
}
`,
    );
    const multi = runScript(bunScript, multiDir);
    assert.equal(multi.output, "");
    assert.match(multi.stdout, /found 2/u);

    // Missing Playwright in bun.lock -> skip cache.
    const noPwDir = join(cwd, "no-pw");
    mkdirSync(noPwDir);
    writeFileSync(
        join(noPwDir, "bun.lock"),
        `{ "lockfileVersion": 1, "packages": { "playwright-core": ["playwright-core@1.58.2", "", {}, "sha512-bbb"] } }\n`,
    );
    const noPw = runScript(bunScript, noPwDir);
    assert.equal(noPw.output, "");
    assert.match(noPw.stdout, /found 0/u);

    // Missing bun.lock -> skip cache.
    const missingLockDir = join(cwd, "missing-lock");
    mkdirSync(missingLockDir);
    const missingLock = runScript(bunScript, missingLockDir);
    assert.equal(missingLock.output, "");
    assert.match(missingLock.stdout, /found 0/u);

    // pnpm mode still parses pnpm-lock.yaml.
    const pnpmDir = join(cwd, "pnpm-mode");
    mkdirSync(pnpmDir);
    writeFileSync(
        join(pnpmDir, "pnpm-lock.yaml"),
        `lockfileVersion: '9.0'\npackages:\n  playwright@1.58.2:\n    resolution: {integrity: sha512-aaa}\n`,
    );
    const pnpmRes = runScript(pnpmScript, pnpmDir);
    assert.match(pnpmRes.output, /^key=playwright-Linux-ARM64-.+-1\.58\.2$/u);
});

await test("readVoyagerCredentials parses secrets.env, rejects malformed input, and always cleans up", () => {
    using workspace = mkdtempDisposableSync(join(tmpdir(), "dsp-voyager-env-"));
    const writeEnv = (name, content) => {
        const dir = join(workspace.path, name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "secrets.env"), content);
        return dir;
    };

    const validDir = writeEnv(
        "valid",
        [
            "TURBO_API='https://cache.example/'",
            "TURBO_TEAM='team-fixture'",
            "TURBO_TOKEN='token-fixture'",
            "TURBO_REMOTE_CACHE_SIGNATURE_KEY='signing-key'",
            "OTHER_SECRET='ignored'",
        ].join("\n"),
    );
    const masked = [];
    assert.deepEqual(
        readVoyagerCredentials(validDir, (value) => masked.push(value)),
        {
            api: "https://cache.example",
            team: "team-fixture",
            token: "token-fixture",
        },
    );
    assert.deepEqual(masked, [
        "https://cache.example/",
        "team-fixture",
        "token-fixture",
    ]);
    assert.equal(existsSync(validDir), false);

    const missingDir = writeEnv(
        "missing",
        "TURBO_API='https://cache.example'\nTURBO_TEAM='team-fixture'",
    );
    assert.throws(
        () => readVoyagerCredentials(missingDir),
        /Missing TURBO_TOKEN handoff setting/u,
    );
    assert.equal(existsSync(missingDir), false);

    const dupDir = writeEnv(
        "dup",
        [
            "TURBO_API='https://cache.example'",
            "TURBO_TEAM='team-fixture'",
            "TURBO_TOKEN='a'",
            "TURBO_TOKEN='b'",
        ].join("\n"),
    );
    assert.throws(
        () => readVoyagerCredentials(dupDir),
        /Duplicate TURBO_TOKEN handoff setting/u,
    );
    assert.equal(existsSync(dupDir), false);

    const malformedDir = writeEnv(
        "malformed",
        [
            "TURBO_API='https://cache.example'",
            "TURBO_TEAM='team-fixture'",
            "TURBO_TOKEN='line1",
            "line2'",
        ].join("\n"),
    );
    assert.throws(
        () => readVoyagerCredentials(malformedDir),
        /Could not parse a handoff setting line/u,
    );
    assert.equal(existsSync(malformedDir), false);

    const quotedMultilineDir = writeEnv(
        "quoted-multiline",
        [
            "TURBO_API='https://cache.example'",
            "TURBO_TEAM='team-fixture'",
            "TURBO_TOKEN='test'",
            "continuation'",
        ].join("\n"),
    );
    assert.throws(
        () => readVoyagerCredentials(quotedMultilineDir),
        /Could not parse a handoff setting line/u,
    );
    assert.equal(existsSync(quotedMultilineDir), false);

    // Bash pre-test cache parser also rejects quoted-first-line multiline tokens and removes the file.
    const workflow = readFileSync(
        new URL("../.github/workflows/reusable-ci.yml", import.meta.url),
        "utf8",
    );
    const rawScript = workflow.match(
        /^ {14}run: &run-ci-stage \|\n((?:^ {18}.*\n)+)/mu,
    )?.[1];
    assert.ok(rawScript);
    const resolved = rawScript
        .replace(/^ {18}/gmu, "")
        .replace(
            /\$\{\{ (?:inputs\.turbo-remote-cache && )?endsWith\(github\.job, '-cache'\) \}\}/gu,
            "true",
        )
        .replace(
            /\$\{\{ inputs\.package-manager == 'bun' && inputs\.node-version == '' \}\}/gu,
            "false",
        )
        .replace(/\$\{\{ inputs\.package-manager \}\}/gu, "pnpm")
        .replace(/\$\{\{ job\.services\.(postgres|redis)\.id \}\}/gu, "");
    const bashWorkspace = join(workspace.path, "bash-multiline");
    mkdirSync(join(bashWorkspace, ".git/dsp-cache-env"), { recursive: true });
    writeFileSync(
        join(bashWorkspace, ".git/dsp-cache-env/secrets.env"),
        [
            "TURBO_API='https://cache.example'",
            "TURBO_TEAM='team-fixture'",
            "TURBO_TOKEN='test'",
            "continuation'",
            "TURBO_REMOTE_CACHE_SIGNATURE_KEY='fixture-signing-key-with-32-bytes'",
        ].join("\n"),
    );
    const res = spawnSync("bash", ["-eo", "pipefail", "-c", resolved], {
        cwd: bashWorkspace,
        env: {
            ...process.env,
            GITHUB_WORKSPACE: bashWorkspace,
            DSP_CI_TEST_STAGE: "gate",
            RUNNER_OS: "Linux",
            RUNNER_ARCH: "ARM64",
        },
        encoding: "utf8",
    });
    assert.equal(res.status, 1);
    assert.match(res.stdout, /Could not parse a cache setting line/u);
    assert.equal(existsSync(join(bashWorkspace, ".git/dsp-cache-env")), false);
});

await test("PR edits check text and commits without cancelling code CI or echoing local paths", async () => {
    const metadata = readFileSync(
        new URL("../.github/workflows/pr-metadata.yml", import.meta.url),
        "utf8",
    );
    const caller = readFileSync(
        new URL("../.github/workflows/ci.yml", import.meta.url),
        "utf8",
    );
    assert.match(
        metadata,
        /types: \[opened, synchronize, reopened, ready_for_review, edited\]/u,
    );
    assert.match(metadata, /group: pr-metadata-/u);
    assert.match(metadata, /runs-on: blacksmith-4vcpu-ubuntu-2404-arm/u);
    assert.doesNotMatch(metadata, /: write|pull_request_target|reusable-ci/u);
    assert.match(
        caller,
        /types: \[opened, synchronize, reopened, ready_for_review\]/u,
    );
    assert.match(caller, /group: ci-/u);
    assert.match(caller, /separate-pr-metadata: true/u);
    assert.match(caller, /submit-mimir-results: false/u);
    const script = metadata.match(
        /- name: Check PR and commit text for local paths\n[^]*?script: \|\n((?:^ {22}.*\n)+)/mu,
    )?.[1];
    assert.ok(script);
    const rule = await import("../packages/sindri/local-path.ts");
    const leak = [
        "/home",
        "example",
        "remnants",
        "code",
        "primary",
        "mimir",
        "docs",
        "ops-triage.md",
    ].join("/");
    const relative = "voodoo docs/ops-triage.md";
    for (const [title, body, message, blocked] of [
        [leak, null, relative, true],
        [relative, `See [docs](${leak})`, relative, true],
        [relative, relative, leak, true],
        [relative, relative, relative, false],
    ]) {
        const errors = [];
        await runInNewContext(`(async () => { ${script} })()`, {
            require: (path) => {
                assert.equal(path, "./dsp/packages/sindri/local-path.ts");
                return rule;
            },
            context: {
                payload: {
                    pull_request: {
                        title,
                        body,
                        base: { sha: "base" },
                        head: { sha: "head" },
                    },
                },
            },
            github: {
                rest: {
                    repos: {
                        async compareCommitsWithBasehead({
                            basehead,
                            page,
                            per_page,
                        }) {
                            assert.equal(basehead, "base...head");
                            const commits = Array.from(
                                { length: 251 },
                                (_, index) => ({
                                    sha: String(index),
                                    commit: {
                                        message:
                                            index === 250 ? message : relative,
                                    },
                                }),
                            );
                            return {
                                data: {
                                    total_commits: commits.length,
                                    commits: commits.slice(
                                        (page - 1) * per_page,
                                        page * per_page,
                                    ),
                                },
                            };
                        },
                    },
                },
            },
            core: { setFailed: (error) => errors.push(error) },
        });
        assert.equal(errors.length, blocked ? 1 : 0);
        if (blocked) {
            assert.match(errors[0], /repo-relative/u);
            assert.ok(!errors[0].includes(leak));
        }
    }
});

await test("reusable-ci pins TEST_DATABASE_URL to IPv4 127.0.0.1:5432", () => {
    const source = readFileSync(
        new URL("../.github/workflows/reusable-ci.yml", import.meta.url),
        "utf8",
    );
    assert.match(
        source,
        /TEST_DATABASE_URL: \$\{\{ inputs\.postgres && 'postgresql:\/\/ci:ci-local-only@127\.0\.0\.1:5432\/ci_test' \|\| '' \}\}/u,
    );
    assert.doesNotMatch(source, /@localhost:5432/u);
});

await test("browser-merge-command skips package-manager setup and submodules and runs custom merge command", () => {
    const source = readFileSync(
        new URL("../.github/workflows/reusable-ci.yml", import.meta.url),
        "utf8",
    );
    assert.match(
        source,
        /^ {12}browser-merge-command:\n {16}description: Optional lightweight Bash command that merges browser reports without package-manager setup or submodules\n {16}type: string\n {16}default: ""$/mu,
    );

    const workflow = browserBuildWorkflow();
    const browser = workflow.job("browser");

    const submodules = browser.match(/submodules: \$\{\{ (.*) \}\}/u)?.[1];
    assert.ok(submodules);
    for (const [command, expected] of [
        ["", "recursive"],
        ["node merge.mjs", "false"],
    ]) {
        assert.equal(
            runInNewContext(
                submodules.replace("inputs.browser-merge-command", "command"),
                { command },
            ),
            expected,
        );
    }
    assert.match(browser, /fetch-depth: 1\n +persist-credentials: false/u);

    const mergeScript = workflow.script("browser", "Merge browser reports");
    using workspace = mkdtempDisposableSync(join(tmpdir(), "dsp-browser-merge-"));
    const bin = join(workspace.path, "bin");
    mkdirSync(bin);
    for (const tool of ["pnpm", "bun"]) {
        const path = join(bin, tool);
        writeFileSync(path, `#!/usr/bin/env bash\necho "${tool}:$*"\n`);
        chmodSync(path, 0o755);
    }
    const runMerge = (packageManager, mergeCommand, expectedStatus = 0) => {
        const script = mergeScript.replace(
            /\$\{\{ inputs\.package-manager \}\}/gu,
            packageManager,
        );
        const result = spawnSync("bash", ["-eo", "pipefail", "-c", script], {
            env: {
                ...process.env,
                PATH: `${bin}:${process.env.PATH}`,
                MERGE_COMMAND: mergeCommand,
            },
            encoding: "utf8",
        });
        assert.equal(result.status, expectedStatus, result.stderr);
        return result.stdout.trim();
    };
    runMerge("bun", "exit 17", 17);
    assert.equal(runMerge("pnpm", "echo custom-merge-ran"), "custom-merge-ran");
    assert.equal(runMerge("bun", "echo custom-merge-ran"), "custom-merge-ran");
    assert.equal(runMerge("pnpm", ""), "pnpm:ci:browser:merge");
    assert.equal(runMerge("bun", ""), "bun:run ci:browser:merge");
});
