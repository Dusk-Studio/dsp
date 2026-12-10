import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";

const treeHash = /^[a-f0-9]{40}$/u;

const sha256 = /^[a-f0-9]{64}$/u;
const reusableWorkflow = "Dusk-Studio/dsp/.github/workflows/reusable-ci.yml";
const excludedProofInputs = ["db-shards", "browser-shards", "unit-shards"];

export function treeProofConfig(rawInputs) {
    const inputs = JSON.parse(rawInputs);
    if (!inputs || typeof inputs !== "object" || Array.isArray(inputs))
        throw new Error("Expected a workflow inputs object");
    for (const key of excludedProofInputs) {
        if (!Object.hasOwn(inputs, key)) continue;
        const count = inputs[key];
        if (!Number.isInteger(count) || count < 1 || count > 256)
            throw new Error(`${key} must be an integer from 1 to 256`);
        delete inputs[key];
    }
    const retained = Object.fromEntries(
        Object.keys(inputs)
            .sort()
            .map((key) => [key, inputs[key]]),
    );
    return createHash("sha256").update(JSON.stringify(retained)).digest("hex");
}

async function readProducerReceipt({ get, run, producerName, now }) {
    if (!Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) return;
    let producer;
    for (let page = 1; ; page++) {
        const { jobs } = await get(
            `/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100&page=${page}`,
        );
        if (!Array.isArray(jobs) || jobs.length > 100) return;
        for (const job of jobs) {
            if (job?.name !== producerName) continue;
            if (producer) return;
            producer = job;
        }
        if (jobs.length < 100) break;
    }
    const requiredSteps = [
        "Record the tested merge tree",
        "Record marker provenance",
    ];
    if (
        !Number.isSafeInteger(producer?.id) ||
        producer.id < 1 ||
        producer.run_id !== run.id ||
        producer.run_attempt !== run.run_attempt ||
        producer.status !== "completed" ||
        producer.conclusion !== "success" ||
        !(Date.parse(producer.completed_at) + 7 * 24 * 60 * 60 * 1000 > now) ||
        !Array.isArray(producer.steps) ||
        !requiredSteps.every((name) =>
            producer.steps.some(
                (step) => step.name === name && step.conclusion === "success",
            ),
        )
    )
        return;

    const log = await get(`/actions/jobs/${producer.id}/logs`);
    const lines = [
        ...log.matchAll(
            /^\d{4}-\d{2}-\d{2}T[^ \r\n]+Z DSP_CI_TREE_PROOF (\{[^\r\n]*\})\r?$/gmu,
        ),
    ];
    if (lines.length !== 1) return;
    const receipt = JSON.parse(lines[0][1]);
    if (
        receipt.jobId !== producer.id ||
        receipt.runId !== run.id ||
        receipt.attempt !== run.run_attempt ||
        typeof receipt.mergeSha !== "string" ||
        !treeHash.test(receipt.mergeSha)
    )
        return;

    const commit = await get(`/git/commits/${receipt.mergeSha}`);
    // Actions exposes the tested PR head, which is the merge commit's second parent.
    if (
        commit?.sha === receipt.mergeSha &&
        commit.tree?.sha === receipt.tree &&
        Array.isArray(commit.parents) &&
        commit.parents.length === 2 &&
        commit.parents[0]?.sha === receipt.base &&
        commit.parents[1]?.sha === run.head_sha
    )
        return receipt;
}

export async function findTreeProof({
    pushSha,
    tree,
    base,
    config,
    producerName,
    repositoryId,
    workflowPath,
    workflowSha,
    get,
    now,
}) {
    if (
        !treeHash.test(pushSha) ||
        !treeHash.test(tree) ||
        !treeHash.test(base) ||
        !sha256.test(config) ||
        !treeHash.test(workflowSha) ||
        !producerName ||
        !Number.isSafeInteger(repositoryId) ||
        !workflowPath
    )
        return;

    try {
        for (let page = 1; ; page++) {
            const pulls = await get(
                `/commits/${pushSha}/pulls?per_page=100&page=${page}`,
            );
            if (!Array.isArray(pulls) || pulls.length > 100) return;
            for (const pull of pulls) {
                if (
                    pull?.state !== "closed" ||
                    !pull.merged_at ||
                    pull.merge_commit_sha !== pushSha ||
                    pull.base?.repo?.id !== repositoryId ||
                    pull.head?.repo?.id !== repositoryId ||
                    !treeHash.test(pull.head.sha)
                )
                    continue;
                const workflow = encodeURIComponent(
                    workflowPath.split("/").at(-1),
                );
                for (let runPage = 1; ; runPage++) {
                    const { workflow_runs: runs } = await get(
                        `/actions/workflows/${workflow}/runs?event=pull_request&status=success&head_sha=${pull.head.sha}&per_page=100&page=${runPage}`,
                    );
                    if (!Array.isArray(runs) || runs.length > 100) return;
                    for (const candidate of runs) {
                        if (
                            !Number.isSafeInteger(candidate?.id) ||
                            candidate.id < 1
                        )
                            continue;
                        const run = await get(`/actions/runs/${candidate.id}`);
                        const eligible =
                            run?.id === candidate.id &&
                            run.repository?.id === repositoryId &&
                            run.head_repository?.id === repositoryId &&
                            run.path === workflowPath &&
                            run.event === "pull_request" &&
                            run.status === "completed" &&
                            run.conclusion === "success" &&
                            run.head_sha === pull.head.sha &&
                            Array.isArray(run.referenced_workflows) &&
                            run.referenced_workflows.some(
                                (workflow) =>
                                    workflow?.path ===
                                        `${reusableWorkflow}@${workflowSha}` &&
                                    workflow.sha === workflowSha,
                            );
                        if (!eligible) continue;
                        const receipt = await readProducerReceipt({
                            get,
                            run,
                            producerName,
                            now,
                        });
                        if (
                            receipt?.tree === tree &&
                            receipt.base === base &&
                            receipt.config === config
                        )
                            return run.id;
                    }
                    if (runs.length < 100) break;
                }
            }
            if (pulls.length < 100) return;
        }
    } catch {
        // An unavailable or unreadable proof means the push runs the full CI.
        return;
    }
}

export function treeProofReport({ project, name, tree, runUrl, source, now }) {
    const timestamp = now.toISOString();
    const compact = timestamp
        .slice(0, 19)
        .replaceAll(/[-:]/gu, "")
        .replace("T", "-");
    return {
        schemaVersion: 1,
        project,
        projectName: name,
        id: `${compact}-unit-${randomBytes(2).toString("hex")}`,
        note: `Tree ${tree} passed in ${runUrl}`,
        startedAt: timestamp,
        endedAt: timestamp,
        status: "passed",
        source,
        scope: {
            kind: "unit",
            groups: [],
            files: [],
            command: "Reuse PR CI results",
        },
        planned: 0,
        modules: [],
        errors: [],
        attachments: [],
        totals: { passed: 0, failed: 0, flaky: 0, skipped: 0 },
    };
}

async function lookupPush() {
    const env = process.env;
    if (env.GITHUB_EVENT_NAME !== "push") return;
    const prefix = `${env.GITHUB_REPOSITORY}/`;
    const workflowRef = env.GITHUB_WORKFLOW_REF ?? "";
    if (!workflowRef.startsWith(prefix)) return;
    const workflowPath = workflowRef.slice(prefix.length).split("@", 1)[0];
    const git = (...args) =>
        execFileSync("git", ["-C", "caller", ...args], { encoding: "utf8" });
    const { before: base, forced } = JSON.parse(
        readFileSync(env.GITHUB_EVENT_PATH, "utf8"),
    );
    if (forced === true) return;
    // Both comparisons must start at the push tip's first parent.
    if (!treeHash.test(base) || git("rev-parse", "HEAD^1").trim() !== base)
        return;
    const tree = git("rev-parse", "HEAD^{tree}").trim();
    const config = treeProofConfig(env.CI_PROOF_INPUTS);
    const now = new Date();
    const signal = AbortSignal.timeout(30_000);
    const get = async (path) => {
        const logs = path.endsWith("/logs");
        const response = await fetch(
            `${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}${path}`,
            {
                headers: {
                    accept: "application/vnd.github+json",
                    authorization: `Bearer ${env.GH_TOKEN}`,
                },
                redirect: logs ? "follow" : "error",
                signal,
            },
        );
        if (!response.ok)
            throw new Error(`GitHub API returned HTTP ${response.status}`);
        return logs ? response.text() : response.json();
    };
    const jobId = Number(env.CI_LOOKUP_JOB_ID);
    if (!Number.isSafeInteger(jobId) || jobId < 1) return;
    const lookup = await get(`/actions/jobs/${jobId}`);
    const lookupSuffix = " / reuse PR CI results";
    if (
        lookup.id !== jobId ||
        lookup.run_id !== Number(env.GITHUB_RUN_ID) ||
        !lookup.name?.endsWith(lookupSuffix)
    )
        return;
    const producerName = `${lookup.name.slice(0, -lookupSuffix.length)} / mark passed PR tree`;
    const runId = await findTreeProof({
        pushSha: git("rev-parse", "HEAD").trim(),
        tree,
        base,
        config,
        producerName,
        repositoryId: Number(env.GITHUB_REPOSITORY_ID),
        workflowPath,
        workflowSha: env.CI_PROOF_WORKFLOW_SHA,
        now: now.getTime(),
        get,
    });
    if (runId === undefined) return;

    const { project, name } = JSON.parse(git("show", "HEAD:mimir.json"));
    const validText = (value) =>
        typeof value === "string" &&
        value.trim() !== "" &&
        value.isWellFormed() &&
        !value.includes("\0");
    if (
        !validText(project) ||
        !validText(name) ||
        project === "." ||
        project === ".."
    )
        return;

    const [sha, subject, author] = git("log", "-1", "--format=%H%x00%s%x00%an")
        .trimEnd()
        .split("\0");
    const runUrl = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${runId}`;
    const report = treeProofReport({
        project,
        name,
        tree,
        runUrl,
        now,
        source: {
            sha,
            branch: env.GITHUB_REF_NAME,
            dirty: false,
            subject,
            author,
        },
    });
    appendFileSync(
        env.GITHUB_OUTPUT,
        `report=${JSON.stringify(report)}\nrun-url=${runUrl}\ntree=${tree}\n`,
    );
}

if (import.meta.main) {
    if (process.argv[2] === "config") {
        console.log(treeProofConfig(process.env.CI_PROOF_INPUTS));
    } else {
        try {
            await lookupPush();
        } catch {
            console.log("Could not prepare PR CI proof. Running full CI.");
        }
    }
}
