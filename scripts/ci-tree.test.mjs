import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    mkdirSync,
    mkdtempDisposableSync,
    readFileSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { reportPush } from "@dusk/test-artifacts";
import { Schema } from "effect";

import { findTreeProof, treeProofConfig, treeProofReport } from "./ci-tree.mjs";

// Fields from GitHub's artifact list, workflow run, and Git commit responses.
const repositoryId = 1481665111;
const workflowPath = ".github/workflows/ci.yml";
const tree = "26ba9d5580a8f7c99ca1ee616da9cccb68ae6678";
const runId = 47921174346;
const base = "28579406a5221233ba47db17133aa845b623f59a";
const mergeSha = "1136addb8014043358e63a06ef6182ab949242aa";
const headSha = "209ece4cdae3fc85819fbb1e79fcc71dec827889";
const workflowSha = mergeSha;
const producerName = "ci / mark passed PR tree";
const jobId = 146985245673;
const config = "b".repeat(64);
const digest = "2ad9ff84a16b27c5206f29e5cdf5ad35b049f0154da1549302018fcc68d1f170";
const artifact = {
    id: 16106155949,
    digest: `sha256:${digest}`,
    name: `ci-pass-${tree}`,
    expired: false,
    expires_at: "2026-12-14T21:18:57Z",
    workflow_run: {
        id: runId,
        repository_id: repositoryId,
        head_repository_id: repositoryId,
    },
};
const run = {
    id: runId,
    run_attempt: 1,
    repository: { id: repositoryId },
    head_repository: { id: repositoryId },
    event: "pull_request",
    status: "completed",
    conclusion: "success",
    path: workflowPath,
    head_sha: headSha,
    referenced_workflows: [
        {
            path: `Dusk-Studio/dsp/.github/workflows/reusable-ci.yml@${workflowSha}`,
            ref: "refs/pull/45/merge",
            sha: workflowSha,
        },
    ],
};
const mergeCommit = {
    sha: mergeSha,
    tree: { sha: tree },
    parents: [{ sha: base }, { sha: headSha }],
};

const producerJob = {
    id: jobId,
    name: producerName,
    run_id: runId,
    run_attempt: 1,
    status: "completed",
    conclusion: "success",
    steps: [
        { name: "Record the tested merge tree", conclusion: "success" },
        { name: "Upload the PR tree marker", conclusion: "success" },
        { name: "Record marker provenance", conclusion: "success" },
    ],
};
const receipt = {
    tree,
    base,
    config,
    runId,
    attempt: 1,
    jobId,
    mergeSha,
    artifactId: artifact.id,
    digest,
};
function lookup(
    artifacts,
    {
        runs = new Map([[runId, run]]),
        jobs = [producerJob],
        proof = receipt,
        comparisonTree = tree,
        comparisonBase = base,
        commits = new Map([[mergeSha, mergeCommit]]),
        requests = [],
    } = {},
) {
    return findTreeProof({
        tree: comparisonTree,
        base: comparisonBase,
        config,
        producerName,
        repositoryId,
        workflowPath,
        workflowSha,
        now: Date.parse("2026-12-07T21:19:00Z"),
        get: (path) => {
            requests.push(path);
            if (
                path ===
                `/actions/artifacts?name=ci-pass-${comparisonTree}&per_page=100&page=1`
            ) {
                return { artifacts, total_count: artifacts.length };
            }
            if (
                path ===
                `/actions/runs/${runId}/attempts/1/jobs?per_page=100&page=1`
            ) {
                return { jobs, total_count: jobs.length };
            }
            if (path === `/actions/jobs/${jobId}/logs`) {
                return `2026-12-07T21:19:00.0000000Z DSP_CI_TREE_PROOF ${JSON.stringify(proof)}\r\n`;
            }
            const commitPath = path.match(/^\/git\/commits\/([0-9a-f]{40})$/u);
            const runPath = path.match(/^\/actions\/runs\/(\d+)$/u);
            const result = commitPath
                ? commits.get(commitPath[1])
                : runs.get(Number(runPath?.[1]));
            if (!result) throw new Error(`Unexpected request ${path}`);
            return result;
        },
    });
}

const prInputs = {
    "db-shards": 4,
    "browser-shards": 4,
    "unit-shards": 4,
    runner: "ubuntu-24.04-arm",
    postgres: true,
    "postgres-image": "postgres:18",
    "db-selection": "",
    "browser-selection": "",
    "tool-mode": false,
    "browser-build-command": "",
};

for (const key of ["db-shards", "browser-shards", "unit-shards"]) {
    await test(`proof digest ignores a change from 4 to 8 in ${key}`, () => {
        const prConfig = treeProofConfig(JSON.stringify(prInputs));
        const pushConfig = treeProofConfig(
            JSON.stringify({ ...prInputs, [key]: 8 }),
        );
        assert.equal(pushConfig, prConfig);
    });
}

for (const [key, value] of Object.entries({
    runner: "ubuntu-24.04",
    postgres: false,
    "postgres-image": "postgres:17",
    "db-selection": "empty",
    "browser-selection": "empty",
    "tool-mode": true,
    "browser-build-command": "pnpm build",
    "future-input": true,
})) {
    await test(`proof digest changes with ${key}`, () => {
        const prConfig = treeProofConfig(JSON.stringify(prInputs));
        const pushConfig = treeProofConfig(
            JSON.stringify({ ...prInputs, [key]: value }),
        );
        assert.notEqual(pushConfig, prConfig);
    });
}

for (const [label, change] of Object.entries({
    "fork head": { head_repository: { id: 42 } },
    "push event": { event: "push" },
    "failed run": { conclusion: "failure" },
    "in-progress run": { status: "in_progress", conclusion: null },
    "other workflow": { path: ".github/workflows/other.yml" },
    "other repository": { repository: { id: 42 } },
    "missing workflow path": { path: undefined },
    "missing reusable workflow metadata": { referenced_workflows: undefined },
    "different resolved reusable workflow SHA": {
        referenced_workflows: [{ ...run.referenced_workflows[0], sha: headSha }],
    },
    "different reusable workflow path": {
        referenced_workflows: [
            {
                ...run.referenced_workflows[0],
                path: `Dusk-Studio/dsp/.github/workflows/other.yml@${workflowSha}`,
            },
        ],
    },
})) {
    await test(`rejects a marker for ${label}`, async () => {
        assert.equal(
            await lookup([artifact], {
                runs: new Map([[runId, { ...run, ...change }]]),
            }),
            undefined,
        );
    });
}

for (const [label, change] of Object.entries({
    "marked expired": { expired: true },
    "past expiry": { expires_at: "2026-12-06T21:18:57Z" },
    "fork artifact": {
        workflow_run: { ...artifact.workflow_run, head_repository_id: 42 },
    },
    "other repository artifact": {
        workflow_run: { ...artifact.workflow_run, repository_id: 42 },
    },
    "other artifact name": { name: "ci-pass-something-else" },
})) {
    await test(`rejects ${label} before requesting the run`, async () => {
        const requests = [];
        assert.equal(
            await lookup([{ ...artifact, ...change }], { requests }),
            undefined,
        );
        assert.deepEqual(requests, [
            `/actions/artifacts?name=ci-pass-${tree}&per_page=100&page=1`,
        ]);
    });
}

await test("same tree proof cannot cover a push with a different change selection base", async () => {
    assert.equal(
        await lookup([artifact], { comparisonBase: mergeSha }),
        undefined,
    );
});

await test("the push CLI reuses an eligible PR tree proof", async (t) => {
    using workspace = mkdtempDisposableSync(join(tmpdir(), "dsp-ci-push-"));
    const cwd = workspace.path;
    const git = (...args) =>
        execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    git("init", "--quiet", "caller");
    const inCaller = (...args) =>
        git(
            "-C",
            "caller",
            "-c",
            "user.name=DSP",
            "-c",
            "user.email=dsp@example.com",
            ...args,
        );
    writeFileSync(
        join(cwd, "caller", "mimir.json"),
        JSON.stringify({ project: "dsp", name: "Dusk shared packages" }),
    );
    inCaller("add", "mimir.json");
    const testedTree = inCaller("write-tree");
    const commit = (subject, ...parents) =>
        inCaller(
            "commit-tree",
            testedTree,
            "-m",
            subject,
            ...parents.flatMap((sha) => ["-p", sha]),
        );
    const before = commit("Base");
    const first = commit("First merge", before, commit("First PR", before));
    const prHead = commit("Second PR", first);
    const after = commit("Second merge", first, prHead);
    inCaller("update-ref", "HEAD", after);

    const eventPath = join(cwd, "event.json");
    const output = join(cwd, "output");
    const script = fileURLToPath(new URL("./ci-tree.mjs", import.meta.url));
    const server = "https://github.example";
    const repository = "Dusk-Studio/dsp";
    const currentRunId = runId + 1;
    const env = {
        ...process.env,
        CI_LOOKUP_JOB_ID: "1",
        CI_PROOF_WORKFLOW_SHA: workflowSha,
        GITHUB_API_URL: "https://api.github.example",
        GITHUB_EVENT_NAME: "push",
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_OUTPUT: output,
        GITHUB_REF_NAME: "main",
        GITHUB_REPOSITORY: repository,
        GITHUB_REPOSITORY_ID: String(repositoryId),
        GITHUB_RUN_ID: String(currentRunId),
        GITHUB_SERVER_URL: server,
        GITHUB_WORKFLOW_REF: `${repository}/${workflowPath}@refs/heads/main`,
    };
    const markerConfig = execFileSync(process.execPath, [script, "config"], {
        cwd,
        env: { ...env, CI_PROOF_INPUTS: JSON.stringify(prInputs) },
        encoding: "utf8",
    }).trim();
    const responses = {
        "/actions/jobs/1": {
            id: 1,
            run_id: currentRunId,
            name: "ci / reuse PR CI results",
        },
        [`/actions/artifacts?name=ci-pass-${testedTree}&per_page=100&page=1`]: {
            artifacts: [{ ...artifact, name: `ci-pass-${testedTree}` }],
        },
        [`/actions/runs/${runId}`]: { ...run, head_sha: prHead },
        [`/actions/runs/${runId}/attempts/1/jobs?per_page=100&page=1`]: {
            jobs: [producerJob],
        },
        [`/actions/jobs/${jobId}/logs`]: `2026-12-07T21:19:00.0000000Z DSP_CI_TREE_PROOF ${JSON.stringify(
            {
                ...receipt,
                tree: testedTree,
                base: first,
                config: markerConfig,
                mergeSha: after,
            },
        )}\n`,
        [`/git/commits/${after}`]: {
            sha: after,
            tree: { sha: testedTree },
            parents: [{ sha: first }, { sha: prHead }],
        },
    };
    const fixture = `data:text/javascript,${encodeURIComponent(`
const responses = ${JSON.stringify(responses)};
globalThis.Date = class extends Date {
    constructor(...args) {
        super(...(args.length ? args : ["2026-12-07T21:19:00Z"]));
    }
};
globalThis.fetch = (url) => {
    console.log("Requested proof");
    const request = new URL(url);
    const path = request.pathname.slice(${`/repos/${repository}`.length}) + request.search;
    const response = responses[path];
    if (response === undefined) throw new Error("Unexpected request " + path);
    return typeof response === "string" ? new Response(response) : Response.json(response);
};`)}`;
    const invoke = (inputs, event = { before: first, forced: false }) => {
        writeFileSync(
            eventPath,
            JSON.stringify({ after, ref: "refs/heads/main", ...event }),
        );
        writeFileSync(output, "");
        const log = execFileSync(
            process.execPath,
            ["--import", fixture, script],
            {
                cwd,
                env: { ...env, CI_PROOF_INPUTS: JSON.stringify(inputs) },
                encoding: "utf8",
            },
        );
        return {
            output: readFileSync(output, "utf8"),
            requested: log.includes("Requested proof"),
        };
    };

    const proofUrl = `run-url=${server}/${repository}/actions/runs/${runId}`;
    assert.ok(invoke(prInputs).output.split("\n").includes(proofUrl));
    assert.deepEqual(invoke(prInputs, { before: first, forced: true }), {
        output: "",
        requested: false,
    });
    assert.deepEqual(invoke(prInputs, { before, forced: false }), {
        output: "",
        requested: false,
    });

    await t.test("accepts reordered keys and changed shard counts", () => {
        const reordered = Object.fromEntries(
            Object.entries({
                ...prInputs,
                "db-shards": 8,
                "browser-shards": 1,
                "unit-shards": 256,
            }).reverse(),
        );
        assert.ok(invoke(reordered).output.split("\n").includes(proofUrl));
    });

    const workflow = readFileSync(
        new URL("../.github/workflows/reusable-ci.yml", import.meta.url),
        "utf8",
    );
    const planner = workflow.match(
        /- &plan-shards\n(?:^ {14}.*\n)*?^ {14}run: \|\n((?:^ {18}.*\n)+)/mu,
    )?.[1];
    assert.ok(planner);
    for (const [key, count] of [
        ["db-shards", 257],
        ["browser-shards", 0],
        ["unit-shards", -1],
        ["unit-shards", 1.5],
    ]) {
        await t.test(`falls back to the planner for ${key}=${count}`, () => {
            assert.deepEqual(invoke({ ...prInputs, [key]: count }), {
                output: "",
                requested: false,
            });
            assert.throws(
                () =>
                    execFileSync("bash", ["-eo", "pipefail", "-c", planner], {
                        env: { ...env, SHARD_COUNT: String(count) },
                        stdio: "pipe",
                    }),
                /Shard count must be an integer from 1 to 256/u,
            );
        });
    }
});

await test("DSP stages require fresh evidence before reporting that tests ran", async (t) => {
    using workspace = mkdtempDisposableSync(join(tmpdir(), "dsp-ci-evidence-"));
    const cwd = workspace.path;
    const stage = fileURLToPath(new URL("./ci.mjs", import.meta.url));
    const output = join(cwd, "output");
    const pnpm = `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
if (process.env.CI_TREE_PROOF_REQUESTED === "1") process.exit(1);
const args = process.argv.slice(2);
const { quality, isolatedQuality, reports = [] } = JSON.parse(process.env.STAGE_FIXTURE);
if (args[0] === "quality" && quality) {
    if (isolatedQuality && (
        Object.keys(process.env).some((name) => name.startsWith("DSP_TURBO_") && process.env[name]) ||
        process.env.TURBO_SCM_BASE !== "base" ||
        process.env.TURBO_SCM_HEAD !== "head"
    )) process.exit(1);
    writeFileSync(args[2], JSON.stringify({ checkRuns: [{ checkKey: "builtin:oxlint" }] }));
}
if (args[0]?.startsWith("test:") || args[2] === "test:browser") {
    for (const [index, report] of reports.entries()) {
        const directory = \`.reports/fresh-\${index}\`;
        mkdirSync(directory, { recursive: true });
        if (report === null) continue;
        writeFileSync(\`\${directory}/report.json\`, typeof report === "string" ? report : JSON.stringify(report));
    }
}
`;
    writeFileSync(join(cwd, "pnpm"), pnpm, { mode: 0o755 });
    const report = (kind, totals, note) => ({
        scope: { kind },
        status: "passed",
        totals,
        note,
    });
    const unit = report("unit", { passed: 1 });
    let runs = 0;
    const invoke = (job, fixture, extraEnv = {}) => {
        // A separate working directory keeps all generated reports local to this stage.
        const runDirectory = join(cwd, `run-${runs++}`);
        mkdirSync(join(runDirectory, ".reports/stale"), { recursive: true });
        writeFileSync(
            join(runDirectory, ".reports/stale/report.json"),
            JSON.stringify(unit),
        );
        mkdirSync(join(runDirectory, "ci-reports"));
        writeFileSync(
            join(runDirectory, "ci-reports/sindri.json"),
            JSON.stringify({ checkRuns: [{ checkKey: "builtin:oxlint" }] }),
        );
        let eventPath = "";
        if (fixture.markdown) {
            const git = (...args) =>
                execFileSync(
                    "git",
                    [
                        "-c",
                        "user.name=DSP",
                        "-c",
                        "user.email=dsp@example.com",
                        ...args,
                    ],
                    { cwd: runDirectory, encoding: "utf8" },
                ).trim();
            git("init", "--quiet");
            git("commit", "--quiet", "--allow-empty", "-m", "Base");
            const before = git("rev-parse", "HEAD");
            writeFileSync(join(runDirectory, "README.md"), "# Change\n");
            git("add", "README.md");
            git("commit", "--quiet", "-m", "Markdown");
            eventPath = join(runDirectory, "event.json");
            writeFileSync(
                eventPath,
                JSON.stringify({ pull_request: { base: { sha: before } } }),
            );
        }
        writeFileSync(output, "");
        execFileSync(process.execPath, [stage, job], {
            cwd: runDirectory,
            env: {
                ...process.env,
                CI_STATIC_ONLY: "",
                CI_TREE_PROOF: "",
                CI_TREE_PROOF_REQUESTED: "1",
                CI_UNIT_SHARDED: "",
                DSP_TURBO_CACHE: "",
                GITHUB_ACTIONS: "false",
                GITHUB_EVENT_PATH: eventPath,
                GITHUB_OUTPUT: output,
                PATH: `${cwd}:${process.env.PATH}`,
                STAGE_FIXTURE: JSON.stringify(fixture),
                ...extraEnv,
            },
        });
        return readFileSync(output, "utf8");
    };
    const tested = "dsp-tree-tested=true\n";
    assert.equal(invoke("gate", { quality: true, reports: [unit] }), tested);
    assert.equal(
        invoke("gate", { quality: true, reports: [unit], markdown: true }),
        "",
    );
    assert.equal(invoke("gate", { reports: [unit] }), "");
    assert.equal(invoke("gate", { quality: true }), "");
    assert.equal(
        invoke("gate", { quality: true }, { CI_UNIT_SHARDED: "1" }),
        tested,
    );
    assert.equal(
        invoke(
            "gate",
            { quality: true, isolatedQuality: true },
            {
                CI_UNIT_SHARDED: "1",
                DSP_TURBO_CACHE: "local:rw,remote:rw",
                DSP_TURBO_FIXTURE: "present",
                TURBO_SCM_BASE: "base",
                TURBO_SCM_HEAD: "head",
            },
        ),
        tested,
    );
    assert.equal(
        invoke("browser", { reports: [report("browser", { flaky: 1 })] }),
        tested,
    );
    assert.equal(invoke("db", { reports: [unit] }), "");
    assert.equal(
        invoke("unit", { reports: [report("unit", { skipped: 2 })] }),
        "",
    );
    const replay = report(
        "unit",
        {},
        "@dusk/test-db#test:unit hash: turbo remote cache hit",
    );
    assert.equal(invoke("unit", { reports: [replay] }), "");
    assert.equal(invoke("unit", { reports: [unit, replay] }), "");
    for (const [label, unreadable] of [
        ["missing report.json", null],
        ["invalid JSON", "{"],
    ]) {
        await t.test(label, () => {
            assert.equal(invoke("unit", { reports: [unit, unreadable] }), "");
        });
    }
    assert.equal(
        invoke("unit", { reports: [unit] }, { CI_TREE_PROOF_REQUESTED: "" }),
        "",
    );
});

await test("shard proof needs a positive marker from every planned shard", () => {
    const workflow = readFileSync(
        new URL("../.github/workflows/reusable-ci.yml", import.meta.url),
        "utf8",
    );
    const shell = (anchor) => {
        const step = workflow.match(
            new RegExp(`^ {12}- &${anchor}\\n(?:^ {14}.*\\n)*`, "m"),
        )?.[0];
        const script = step?.match(/^ {14}run: \|\n((?:^ {18}.*\n)*)/m)?.[1];
        assert.ok(script, `missing ${anchor} step`);
        return script.replace(/^ {18}/gm, "");
    };
    const extract = shell("extract-shard-reports");
    const requireTested = shell("require-tested-shards");
    const tested = `commit=${mergeSha}\n`;
    const invoke = (shards, files, archiveFiles) => {
        using workspace = mkdtempDisposableSync(join(tmpdir(), "dsp-ci-shards-"));
        const cwd = workspace.path;
        const directory = join(cwd, "dsp-tested-shards");
        const output = join(cwd, "output");
        mkdirSync(directory);
        writeFileSync(output, "");
        for (const [file, contents] of Object.entries(files)) {
            writeFileSync(join(directory, file), contents);
        }
        const env = {
            ...process.env,
            CI_TREE_PROOF_REQUESTED: "1",
            DSP_CI_ARTIFACT_PREFIX: "browser-blob",
            DSP_CI_FLATTEN_REPORTS: "1",
            DSP_CI_REPORT_DIR: join(cwd, "reports"),
            DSP_CI_SHARDS: JSON.stringify(shards),
            DSP_CI_TEST_KIND: "browser",
            RUNNER_TEMP: cwd,
            GITHUB_OUTPUT: output,
        };
        if (archiveFiles) {
            for (const [index, filenames] of archiveFiles.entries()) {
                const artifact = `browser-blob-${index + 1}`;
                const directory = join(cwd, "dsp-shard-archives", artifact);
                const input = join(cwd, artifact);
                mkdirSync(directory, { recursive: true });
                mkdirSync(input);
                for (const name of filenames) {
                    writeFileSync(join(input, name), `${mergeSha}\n`);
                }
                execFileSync(
                    "python3",
                    [
                        "-I",
                        "-m",
                        "zipfile",
                        "-c",
                        join(directory, "artifact.zip"),
                        ...filenames,
                    ],
                    { cwd: input },
                );
            }
            execFileSync("bash", ["-eo", "pipefail", "-c", extract], {
                cwd,
                env,
            });
        }
        execFileSync("bash", ["-eo", "pipefail", "-c", requireTested], {
            cwd,
            env,
        });
        return readFileSync(output, "utf8");
    };
    const browser = "dsp-ci-browser-tested-1.txt";
    assert.equal(invoke([], { [browser]: `${mergeSha}\n` }), "");
    assert.equal(invoke([1], {}), "");
    assert.equal(invoke([1], { "dsp-shard-1-of-1.result": "passed\n" }), "");
    assert.equal(invoke([1], { [browser]: "skipped\n" }), "");
    assert.equal(invoke([1, 2], { [browser]: `${mergeSha}\n` }), "");
    const otherShard = "dsp-ci-browser-tested-2.txt";
    assert.equal(
        invoke([1, 2], {
            [browser]: `${mergeSha}\n`,
            [otherShard]: `${headSha}\n`,
        }),
        "",
    );
    assert.equal(
        invoke([1, 2], {}, [[browser, otherShard], ["caller-result.txt"]]),
        "",
    );
    assert.equal(invoke([1, 2], {}, [[browser], [otherShard]]), tested);
});

await test("the PR tree marker uses the merge commit tested by all stages", async (t) => {
    const workflow = readFileSync(
        new URL("../.github/workflows/reusable-ci.yml", import.meta.url),
        "utf8",
    );
    const script = workflow.match(
        /- name: Record the tested merge tree\n[^]*?run: \|\n((?:^ {18}.*\n)+)/mu,
    )?.[1];
    assert.ok(script);
    using workspace = mkdtempDisposableSync(
        join(tmpdir(), "dsp-mark-tested-tree-"),
    );
    const cwd = workspace.path;
    symlinkSync(fileURLToPath(new URL("../", import.meta.url)), join(cwd, "dsp"));
    const git = (...args) =>
        execFileSync(
            "git",
            ["-c", "user.name=DSP", "-c", "user.email=dsp@example.com", ...args],
            { cwd, encoding: "utf8" },
        ).trim();
    git("init", "--quiet");
    git("commit", "--quiet", "--allow-empty", "-m", "Event base");
    const eventBase = git("rev-parse", "HEAD");
    const actualTree = git("rev-parse", "HEAD^{tree}");
    const prHead = git(
        "commit-tree",
        actualTree,
        "-p",
        eventBase,
        "-m",
        "PR change",
    );
    const actualBase = git(
        "commit-tree",
        actualTree,
        "-p",
        eventBase,
        "-m",
        "New base",
    );
    const oldMerge = git(
        "commit-tree",
        actualTree,
        "-p",
        eventBase,
        "-p",
        prHead,
        "-m",
        "Old merge",
    );
    const actualMerge = git(
        "commit-tree",
        actualTree,
        "-p",
        actualBase,
        "-p",
        prHead,
        "-m",
        "New merge",
    );
    git("update-ref", "HEAD", actualMerge);
    writeFileSync(
        join(cwd, "curl"),
        '#!/bin/sh\nfor url do :; done\n[ "$url" = "$GITHUB_API_URL/repos/$GITHUB_REPOSITORY/git/commits/$GATE_TESTED_COMMIT" ] || exit 1\nprintf "%s\\n" "$COMMIT_RESPONSE"\n',
        { mode: 0o755 },
    );
    for (const [label, expectedBase, dbCommit, accepted] of [
        ["existing matching checkout", actualBase, actualMerge, true],
        ["base moved before all checkouts", eventBase, actualMerge, true],
        ["base moved between checkouts", actualBase, oldMerge, false],
        ["checkout evidence is missing", actualBase, "", false],
    ]) {
        await t.test(label, () => {
            using run = mkdtempDisposableSync(
                join(tmpdir(), "dsp-mark-tree-result-"),
            );
            const output = join(run.path, "output");
            writeFileSync(output, "");
            const log = execFileSync("bash", ["-eo", "pipefail", "-c", script], {
                cwd,
                env: {
                    ...process.env,
                    PATH: `${cwd}:${process.env.PATH}`,
                    GITHUB_API_URL: "https://api.github.example",
                    GITHUB_SERVER_URL: "https://github.example",
                    GITHUB_REPOSITORY: "Dusk-Studio/dsp",
                    GITHUB_REF: "refs/pull/55/merge",
                    GITHUB_SHA: actualMerge,
                    GITHUB_RUN_ID: String(runId),
                    GITHUB_RUN_ATTEMPT: "1",
                    GITHUB_OUTPUT: output,
                    RUNNER_TEMP: run.path,
                    PRODUCER_JOB_ID: String(jobId),
                    CI_PROOF_INPUTS: JSON.stringify(prInputs, null, 2),
                    PR_BASE_SHA: expectedBase,
                    PR_HEAD_SHA: prHead,
                    GATE_TESTED_COMMIT: actualMerge,
                    DB_TESTED_COMMIT: dbCommit,
                    UNIT_TESTED_COMMIT: actualMerge,
                    BROWSER_TESTED_COMMIT: actualMerge,
                    COMMIT_RESPONSE: JSON.stringify({
                        sha: actualMerge,
                        tree: { sha: actualTree },
                        parents: [{ sha: actualBase }, { sha: prHead }],
                    }),
                },
                encoding: "utf8",
            });
            const marker = join(run.path, "ci-pass.json");
            if (accepted) {
                assert.equal(
                    readFileSync(output, "utf8"),
                    `tree=${actualTree}\n`,
                );
                const proof = JSON.parse(readFileSync(marker, "utf8"));
                assert.equal(
                    proof.config,
                    treeProofConfig(JSON.stringify(prInputs)),
                );
                assert.deepEqual(
                    [proof.mergeSha, proof.base, proof.tree],
                    [actualMerge, actualBase, actualTree],
                );
            } else {
                assert.match(log, /^::notice::/mu);
                assert.ok(log.includes(actualMerge));
                assert.ok(log.includes(dbCommit || "missing"));
                assert.equal(readFileSync(output, "utf8"), "");
                assert.throws(() => readFileSync(marker), { code: "ENOENT" });
            }
        });
    }
});

await test("rejects a receipt tree that matches the push but differs from the merge commit", async () => {
    assert.equal(
        await lookup([{ ...artifact, name: `ci-pass-${headSha}` }], {
            proof: { ...receipt, tree: headSha },
            comparisonTree: headSha,
        }),
        undefined,
    );
});

await test("rejects a receipt base that matches the push but differs from the merge commit's first parent", async () => {
    assert.equal(
        await lookup([artifact], {
            proof: { ...receipt, base: headSha },
            comparisonBase: headSha,
        }),
        undefined,
    );
});

await test("rejects a merge commit whose second parent differs from the run's head", async () => {
    assert.equal(
        await lookup([artifact], {
            runs: new Map([[runId, { ...run, head_sha: base }]]),
        }),
        undefined,
    );
});

await test("falls back when GitHub cannot return the merge commit", async () => {
    assert.equal(await lookup([artifact], { commits: new Map() }), undefined);
});

await test("a successful run cannot lend its name to an artifact from a different job", async () => {
    assert.equal(
        await lookup([artifact], {
            jobs: [{ ...producerJob, name: "ci / gate" }],
        }),
        undefined,
    );
});

for (const [label, change] of Object.entries({
    "wrong artifact ID": { artifactId: artifact.id + 1 },
    "wrong artifact digest": { digest: "0".repeat(64) },
    "wrong run": { runId: runId + 1 },
    "wrong attempt": { attempt: 2 },
    "wrong tree": { tree: mergeSha },
    "wrong workflow inputs": { config: "a".repeat(64) },
    "wrong job": { jobId: jobId + 1 },
})) {
    await test(`rejects a producer receipt with the ${label}`, async () => {
        assert.equal(
            await lookup([artifact], { proof: { ...receipt, ...change } }),
            undefined,
        );
    });
}

await test("failed pointer preparation leaves every suite eligible", () => {
    const workflow = readFileSync(
        new URL("../.github/workflows/reusable-ci.yml", import.meta.url),
        "utf8",
    );
    // Match job blocks by indentation so step conditions cannot satisfy the check.
    for (const job of [
        "gate",
        "plan",
        "browser",
        "db-plan",
        "db",
        "unit-plan",
        "unit",
    ]) {
        const block =
            workflow.match(
                new RegExp(`^    ${job}:\n(?:^ {8}.*\n|^\n)*`, "m"),
            )?.[0] ?? "";
        assert.match(
            block,
            /^        needs:(?:\n {12}| )[^\n]*\btree-proof\b/m,
            job,
        );
        if (job === "gate" || job === "unit-plan" || job === "unit") {
            assert.match(
                block,
                /^        if: .*needs\.tree-proof\.result != 'success' \|\| needs\.tree-proof\.outputs\.reused != 'true'/m,
                job,
            );
        }
    }
});
await test("tree reuse is confirmed only after the pointer artifact uploads", () => {
    const workflow = readFileSync(
        new URL("../.github/workflows/reusable-ci.yml", import.meta.url),
        "utf8",
    );
    const job =
        workflow.match(/^    tree-proof:\n(?:^ {8}.*\n|^\n)*/mu)?.[0] ?? "";
    assert.doesNotMatch(workflow, /^    tree-lookup:/mu);
    assert.match(job, /reused:.*steps\.confirm-upload\.outputs\.reused/u);
    assert.match(job, /if:.*steps\.lookup\.outputs\.report != ''/u);
    assert.match(
        job,
        /id: upload-proof\n +if:.*steps\.write-proof\.outcome == 'success'/u,
    );
    const step =
        /- name: Expect Mimir results artifact\n +if:.*steps\.upload-proof\.outcome == 'success'[^]*?run: \|\n((?:^ {18}.*\n)+)/mu.exec(
            job,
        );
    assert.ok(step);
    using workspace = mkdtempDisposableSync(join(tmpdir(), "dsp-ci-pointer-"));
    const output = join(workspace.path, "output");
    for (const { id, status, marker } of [
        { id: "", status: 1, marker: "" },
        { id: "16106155949", status: 0, marker: "reused=true\n" },
    ]) {
        writeFileSync(output, "");
        const check = execFileSync(
            "bash",
            ["-c", 'bash -eo pipefail -c "$SCRIPT"; printf "%s" "$?"'],
            {
                encoding: "utf8",
                env: {
                    ...process.env,
                    SCRIPT: step[1],
                    GITHUB_OUTPUT: output,
                    ARTIFACT_ID: id,
                },
            },
        );
        assert.equal(Number(check), status);
        assert.equal(readFileSync(output, "utf8"), marker);
    }
});

await test("finds the trusted marker among several and falls back on API error", async () => {
    const other = {
        ...artifact,
        workflow_run: { ...artifact.workflow_run, id: 123 },
    };
    assert.equal(
        await lookup([other, artifact], {
            runs: new Map([
                [123, { ...run, id: 123, conclusion: "failure" }],
                [runId, run],
            ]),
        }),
        runId,
    );
    assert.equal(await lookup([other, artifact]), undefined);
});

await test("the pointer decodes as a passed Mimir report with no cases", () => {
    const runUrl = `https://github.com/Dusk-Studio/dsp/actions/runs/${runId}`;
    const report = treeProofReport({
        project: "dusk-shared-packages",
        name: "Dusk shared packages",
        tree,
        runUrl,
        source: {
            sha: tree,
            branch: "main",
            dirty: false,
            subject: "Merge PR",
            author: "DSP",
        },
        now: new Date("2027-03-07T16:16:07Z"),
    });
    const parsed = Schema.decodeUnknownSync(reportPush)({
        contract: 1,
        report,
        cases: [],
        ci: {
            repository: "Dusk-Studio/dsp",
            runId: runId + 1,
            attempt: 1,
            jobId: 456,
        },
    });
    assert.equal(parsed.report.status, "passed");
    assert.equal(parsed.report.note, `Tree ${tree} passed in ${runUrl}`);
    assert.deepEqual(parsed.report.totals, {
        passed: 0,
        failed: 0,
        flaky: 0,
        skipped: 0,
    });
});
