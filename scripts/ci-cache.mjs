import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    cpSync,
    createWriteStream,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const githubRetryDelays = [2_000, 5_000, 10_000];
const zipExtractor = fileURLToPath(new URL("./ci-cache-zip.py", import.meta.url));

export function voyagerArtifactHash(repository, key) {
    return createHash("sha256")
        .update(`dsp-handoff-v1:${repository}:${key}`)
        .digest("hex");
}

export function readVoyagerCredentials(
    directory,
    mask = (value) => {
        if (process.env.GITHUB_ACTIONS === "true") {
            process.stdout.write(`::add-mask::${value.replaceAll("%", "%25")}\n`);
        }
    },
) {
    const file = join(directory, "secrets.env");
    let raw;
    try {
        raw = readFileSync(file, "utf8");
    } finally {
        rmSync(file, { force: true });
        rmSync(directory, { recursive: true, force: true });
    }
    const required = ["TURBO_API", "TURBO_TEAM", "TURBO_TOKEN"];
    const requiredSet = new Set(required);
    const credentials = {};
    for (const line of raw.split("\n")) {
        if (!line) continue;
        if (!/^[A-Za-z_][A-Za-z0-9_]*='.*'$/u.test(line) || line.includes("\r")) {
            throw new Error("Could not parse a handoff setting line");
        }
        const eq = line.indexOf("=");
        const key = line.slice(0, eq);
        if (!requiredSet.has(key)) continue;
        if (Object.hasOwn(credentials, key)) {
            throw new Error(`Duplicate ${key} handoff setting`);
        }
        const value = line.slice(eq + 2, -1);
        if (!value) {
            throw new Error(`${key} must be a nonempty single line`);
        }
        mask(value);
        credentials[key] = value;
    }
    for (const key of required) {
        if (!credentials[key]) {
            throw new Error(`Missing ${key} handoff setting`);
        }
    }
    return {
        api: credentials.TURBO_API.replace(/\/+$/u, ""),
        team: credentials.TURBO_TEAM,
        token: credentials.TURBO_TOKEN,
    };
}

export function handoffKey(runId, attempt, producer) {
    if (
        ![runId, attempt].every(
            (value) => Number.isSafeInteger(value) && value > 0,
        ) ||
        !/^[a-z0-9-]+$/u.test(producer)
    )
        throw new Error("Invalid cache handoff identity");
    return `dsp-handoff-${runId}-${attempt}-${producer}`;
}

async function githubGet(github, path, waitForRetry, retryNotFound = false) {
    for (let retry = 0; ; retry++) {
        const response = await fetch(github.api + path, {
            headers: {
                accept: "application/vnd.github+json",
                authorization: `Bearer ${github.token}`,
            },
            signal: AbortSignal.timeout(120_000),
        });
        if (response.ok) return response;
        await response.body?.cancel();
        const delay = githubRetryDelays[retry];
        const retryable =
            response.status === 429 ||
            response.status >= 500 ||
            (retryNotFound && response.status === 404);
        if (delay === undefined || !retryable) {
            throw new Error(`GitHub API returned HTTP ${response.status}`);
        }
        await waitForRetry(delay);
    }
}

async function listRunItems(github, path, key, waitForRetry) {
    const items = [];
    for (let page = 1; ; page++) {
        const response = await githubGet(
            github,
            `${path}?per_page=100&page=${page}`,
            waitForRetry,
        );
        const batch = (await response.json())[key];
        items.push(...batch);
        if (batch.length < 100) return items;
    }
}

function handoffStep(job, stepName) {
    return job.steps?.find(
        (step) => step.name === stepName && step.conclusion === "success",
    );
}

function hasCopiedTimestamps(job) {
    return Date.parse(job.created_at) > Date.parse(job.completed_at);
}

function isCopiedExecution(copy, original, stepName) {
    const copyStep = handoffStep(copy, stepName);
    const originalStep = handoffStep(original, stepName);
    return (
        hasCopiedTimestamps(copy) &&
        copy.started_at &&
        copy.started_at === original.started_at &&
        copy.completed_at === original.completed_at &&
        copy.runner_id != null &&
        copy.runner_id === original.runner_id &&
        copy.runner_name === original.runner_name &&
        copyStep?.started_at &&
        copyStep.started_at === originalStep?.started_at &&
        copyStep.completed_at &&
        copyStep.completed_at === originalStep.completed_at
    );
}

export async function listHandoffProducers(
    github,
    kind = "mimir",
    waitForRetry = sleep,
) {
    if (!Number.isSafeInteger(github.attempt) || github.attempt < 1) {
        throw new Error("Missing GitHub run attempt");
    }
    const run = `/repos/${github.repository}/actions/runs/${github.runId}`;
    const submitName =
        github.consumerJobName ??
        (kind === "mimir" ? "Mimir / submit Mimir results" : kind);
    const stepName =
        kind === "mimir"
            ? "Expect Mimir results cache"
            : kind === "browser"
              ? "Cache browser report"
              : "Cache shard results";
    const producerName =
        kind === "mimir"
            ? /^(gate|db|db tests with Turbo cache|reuse PR CI results|(browser|db|unit)-shard \([1-9]\d*\))$/u
            : new RegExp(String.raw`^${kind}-shard \([1-9]\d*\)$`, "u");
    let jobPrefix;
    const producers = new Map();
    // The current attempt owns the plan. Earlier attempts can only replace a
    // copied job with the execution that produced its archive.
    for (let attempt = github.attempt; attempt > 0; attempt--) {
        const jobs = await listRunItems(
            github,
            `${run}/attempts/${attempt}/jobs`,
            "jobs",
            waitForRetry,
        );
        if (attempt === github.attempt && github.detached && kind === "mimir") {
            // The follow-up has no consumer job in the source run.
            const stages = jobs.filter(
                (job) =>
                    job.run_id === github.runId &&
                    job.name.endsWith(" / stage Mimir results"),
            );
            if (stages.length !== 1 || stages[0].conclusion !== "skipped")
                throw new Error("Expected one deferred Mimir stage");
            jobPrefix = stages[0].name.slice(0, -"stage Mimir results".length);
        } else if (attempt === github.attempt) {
            const submitJob = jobs.find(
                (job) =>
                    job.id === (github.consumerJobId ?? github.submissionJobId) &&
                    job.run_id === github.runId,
            );
            if (!submitJob?.name.endsWith(` / ${submitName}`)) {
                throw new Error(
                    "Missing GitHub handoff consumer job in current attempt",
                );
            }
            jobPrefix = submitJob.name.slice(0, -submitName.length);
        }
        for (const job of jobs) {
            if (
                job.run_id !== github.runId ||
                !job.name.startsWith(jobPrefix) ||
                !producerName.test(job.name.slice(jobPrefix.length))
            ) {
                continue;
            }
            const previous = producers.get(job.name);
            if (previous?.attempt === attempt && previous.job.id !== job.id) {
                throw new Error(
                    `Duplicate GitHub producer job ${job.name} in attempt ${attempt}`,
                );
            }
            if (
                attempt === github.attempt ||
                (previous && isCopiedExecution(previous.job, job, stepName))
            ) {
                producers.set(job.name, { job, attempt });
            }
        }
        if (
            ![...producers.values()].some(({ job }) => hasCopiedTimestamps(job))
        ) {
            break;
        }
    }
    const selected = [...producers.values()].filter(
        ({ job }) => kind !== "mimir" || handoffStep(job, stepName),
    );
    if (selected.some(({ job }) => hasCopiedTimestamps(job)))
        throw new Error("Could not identify original handoff producer");
    return selected;
}

export function parseVoyagerReceipt(log, key) {
    const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const pattern = new RegExp(
        `^(?:\\d{4}-\\d{2}-\\d{2}T[^ \\r\\n]+Z )?DSP_HANDOFF_VOYAGER ${escapedKey} ([0-9a-f]{64}) ([0-9a-f]{64}) (\\d+)\\r?$`,
        "gmu",
    );
    const matches = [...log.matchAll(pattern)];
    if (matches.length !== 1) {
        throw new Error(
            `Missing or duplicate voyager0 handoff receipt for ${key}`,
        );
    }
    const [, artifactHash, sha256, rawBytes] = matches[0];
    const bytes = Number(rawBytes);
    if (!Number.isSafeInteger(bytes) || bytes < 1) {
        throw new Error(`Invalid voyager0 handoff byte length for ${key}`);
    }
    return { artifactHash, sha256, bytes };
}

async function fetchVoyagerArtifact(voyager, artifactHash, waitForRetry) {
    const teamParam = voyager.team.startsWith("team_") ? "teamId" : "slug";
    const url = `${voyager.api}/v8/artifacts/${artifactHash}?${teamParam}=${encodeURIComponent(voyager.team)}`;
    for (let retry = 0; ; retry++) {
        let response;
        try {
            response = await fetch(url, {
                headers: {
                    authorization: `Bearer ${voyager.token}`,
                },
                signal: AbortSignal.timeout(300_000),
            });
            if (response.ok && response.body) return response;
            const delay = githubRetryDelays[retry];
            const retryable =
                response.status === 404 ||
                response.status === 429 ||
                response.status >= 500;
            if (delay === undefined || !retryable) {
                const detail = (await response.text().catch(() => "")).slice(
                    0,
                    200,
                );
                throw new Error(
                    `voyager0 returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
                );
            }
            await response.body?.cancel();
            await waitForRetry(delay);
        } catch (error) {
            const delay = githubRetryDelays[retry];
            if (delay === undefined || response) throw error;
            await waitForRetry(delay);
        }
    }
}

export async function restoreVoyagerHandoff(
    github,
    jobId,
    key,
    voyager,
    waitForRetry = sleep,
) {
    const logResponse = await githubGet(
        github,
        `/repos/${github.repository}/actions/jobs/${jobId}/logs`,
        waitForRetry,
        true,
    );
    const log = await logResponse.text();
    const {
        artifactHash,
        sha256: expectedSha,
        bytes: expectedBytes,
    } = parseVoyagerReceipt(log, key);
    const expectedHash = voyagerArtifactHash(github.repository, key);
    if (artifactHash !== expectedHash) {
        throw new Error(`voyager0 handoff hash mismatch for ${key}`);
    }
    const response = await fetchVoyagerArtifact(
        voyager,
        artifactHash,
        waitForRetry,
    );
    const root = mkdtempSync(
        join(process.env.RUNNER_TEMP || tmpdir(), "dsp-handoff-"),
    );
    const archivePath = join(root, "handoff.zip");
    const destination = join(root, "data");
    mkdirSync(destination);
    try {
        const hash = createHash("sha256");
        let actualBytes = 0;
        const out = createWriteStream(archivePath);
        await new Promise((resolveStream, rejectStream) => {
            const readable = Readable.fromWeb(response.body);
            readable.on("data", (chunk) => {
                hash.update(chunk);
                actualBytes += chunk.length;
            });
            readable.on("error", rejectStream);
            out.on("error", rejectStream);
            out.on("finish", resolveStream);
            readable.pipe(out);
        });
        const actualSha = hash.digest("hex");
        if (actualBytes !== expectedBytes || actualSha !== expectedSha) {
            throw new Error(
                `voyager0 handoff integrity check failed for ${key} (bytes ${actualBytes}/${expectedBytes})`,
            );
        }
        execFileSync("python3", [zipExtractor, archivePath, destination], {
            stdio: "inherit",
        });
    } finally {
        rmSync(archivePath, { force: true });
    }
    return destination;
}

export async function restoreMimirHandoffs(github, restoreOrVoyager, stageRoot) {
    const restore =
        typeof restoreOrVoyager === "function"
            ? restoreOrVoyager
            : (key, _paths, jobId) =>
                  restoreVoyagerHandoff(github, jobId, key, restoreOrVoyager);
    const entries = {};
    if (stageRoot) mkdirSync(stageRoot, { recursive: true });
    for (const { job, attempt } of await listHandoffProducers(github)) {
        const key = handoffKey(github.runId, attempt, `mimir-${job.id}`);
        try {
            const directory = await restore(key, undefined, job.id);
            if (stageRoot) {
                const staged = join(stageRoot, key);
                cpSync(directory, staged, { recursive: true });
                entries[key] = { relativeDirectory: key };
            } else {
                entries[key] = { directory };
            }
        } catch {
            entries[key] = { error: "voyager0 handoff is missing or unreadable" };
        }
    }
    const manifest = stageRoot
        ? join(stageRoot, "manifest.json")
        : join(process.env.RUNNER_TEMP, "dsp-mimir-handoffs.json");
    writeFileSync(manifest, JSON.stringify(entries));
    return manifest;
}

export function restoredMimirEntry(key) {
    const manifestPath = process.env.DSP_MIMIR_HANDOFFS;
    const entries = JSON.parse(readFileSync(manifestPath, "utf8"));
    const entry = entries[key];
    if (entry?.error) throw new Error(entry.error);
    if (entry?.directory) return entry.directory;
    if (entry?.relativeDirectory) {
        return join(manifestPath, "..", entry.relativeDirectory);
    }
    throw new Error("Missing restored handoff");
}

export async function restoreShardHandoffs(
    github,
    { kind, shards, reportDirectory, prefix },
    restoreOrVoyager,
) {
    const restore =
        typeof restoreOrVoyager === "function"
            ? restoreOrVoyager
            : (key, _paths, jobId) =>
                  restoreVoyagerHandoff(github, jobId, key, restoreOrVoyager);
    if (
        !Array.isArray(shards) ||
        shards.length < 1 ||
        shards.length > 256 ||
        shards.some((n, i) => n !== i + 1)
    )
        throw new Error("Invalid shard plan");
    const producers = await listHandoffProducers(github, kind);
    let failed = 0;
    for (const shard of shards) {
        const matches = producers.filter(({ job }) =>
            job.name.endsWith(` / ${kind}-shard (${shard})`),
        );
        try {
            if (matches.length !== 1)
                throw new Error("Missing or duplicate shard producer");
            const { job, attempt } = matches[0];
            const key = handoffKey(
                github.runId,
                attempt,
                `${prefix}-${shard}-${job.id}`,
            );
            const directory = await restore(key, `${reportDirectory}/`, job.id);
            const nested = join(directory, reportDirectory);
            const source = existsSync(nested) ? nested : directory;
            if (readdirSync(source).length === 0)
                throw new Error("Missing restored shard directory");
            cpSync(
                source,
                join(
                    process.env.RUNNER_TEMP,
                    "dsp-shard-archives",
                    `${prefix}-${shard}`,
                ),
                { recursive: true },
            );
        } catch (error) {
            console.error(
                `Missing shard handoff: ${prefix}-${shard}: ${error.message}`,
            );
            failed++;
        }
    }
    if (failed) throw new Error(`Failed to restore ${failed} shard handoff(s)`);
}
