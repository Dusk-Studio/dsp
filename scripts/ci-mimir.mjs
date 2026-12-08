import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    appendFileSync,
    createWriteStream,
    existsSync,
    mkdtempDisposableSync,
    readdirSync,
    readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";

import { mimirConfig, pushReport, pushSindriResults } from "@dusk/test-artifacts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Schedule, Schema } from "effect";

const decodeConfig = Schema.decodeUnknownSync(
    Schema.fromJsonString(mimirConfig),
    { onExcessProperty: "error" },
);
const githubRetryDelays = [2_000, 5_000, 10_000];

function warnMimir(message, ...secrets) {
    for (const secret of secrets) {
        if (secret) message = message.replaceAll(secret, "***");
    }
    const warning = `Mimir: ${message.replace(/\s+/gu, " ")}`;
    console.warn(`::warning::${warning.replaceAll("%", "%25")}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
        const html = warning
            .replaceAll("&", "&amp;")
            .replaceAll("<", "&lt;")
            .replaceAll(">", "&gt;");
        try {
            appendFileSync(process.env.GITHUB_STEP_SUMMARY, `<p>${html}</p>\n`);
        } catch {
            console.warn("::warning::Mimir: Could not write job summary");
        }
    }
}

function errorMessage(error) {
    const message = error?.message || "Unknown error";
    return error?.status ? `HTTP ${error.status}: ${message}` : message;
}

async function submit(label, jobId, effect, warn, reportId) {
    try {
        const result = await Effect.runPromise(
            effect.pipe(
                Effect.provide(NodeServices.layer),
                Effect.timeout("15 seconds"),
                Effect.retry({
                    times: 2,
                    schedule: Schedule.spaced("2 seconds"),
                    while: (error) =>
                        error._tag === "TimeoutError" ||
                        error.message.startsWith("Cannot reach Mimir") ||
                        error.status === 429 ||
                        error.status >= 500,
                }),
            ),
        );
        return { result };
    } catch (error) {
        const name = reportId ? `${label} ${reportId}` : label;
        warn(`${name} for GitHub job ${jobId}: ${errorMessage(error)}`);
    }
}

function sindriSubmissionId({ repository, runId, attempt, jobId }) {
    const input = JSON.stringify([
        repository.toLowerCase(),
        runId,
        attempt,
        jobId,
    ]);
    const bytes = createHash("sha256").update(input).digest().subarray(0, 16);
    // Mark the hash-derived ID as an RFC 9562 version 8 UUID.
    bytes[6] = (bytes[6] & 0x0f) | 0x80;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.toString("hex");
    return [
        hex.slice(0, 8),
        hex.slice(8, 12),
        hex.slice(12, 16),
        hex.slice(16, 20),
        hex.slice(20),
    ].join("-");
}

async function submitArchive(destination, directory, ci, sha, branch, warn) {
    const sindriFile = join(directory, "ci-reports", "sindri.json");
    const hasSindri = existsSync(sindriFile);
    let sindriAccepted = false;
    if (hasSindri) {
        try {
            const { project, name, modules } = decodeConfig(
                readFileSync(join(directory, "mimir.json"), "utf8"),
            );
            const submission = await submit(
                "Sindri",
                ci.jobId,
                pushSindriResults(destination, {
                    submissionId: sindriSubmissionId(ci),
                    project,
                    name,
                    modules,
                    sha,
                    branch,
                    results: JSON.parse(readFileSync(sindriFile, "utf8")),
                    ci,
                }),
                warn,
            );
            sindriAccepted = Boolean(submission);
        } catch (error) {
            warn(
                `Could not read Sindri results for GitHub job ${ci.jobId}: ${errorMessage(error)}`,
            );
        }
    }

    const reportsDirectory = join(directory, ".reports");
    const reports = existsSync(reportsDirectory)
        ? readdirSync(reportsDirectory, { withFileTypes: true }).filter((entry) =>
              entry.isDirectory(),
          )
        : [];
    let reportsAccepted = 0;
    for (const report of reports) {
        const submission = await submit(
            "Report",
            ci.jobId,
            pushReport(destination, {
                directory: join(reportsDirectory, report.name),
                ci,
            }),
            warn,
            report.name,
        );
        if (!submission) continue;
        reportsAccepted++;
        for (const attachment of submission.result.pendingAttachments) {
            warn(
                `Report ${report.name} for GitHub job ${ci.jobId}, pending attachment ${attachment.path}: ${attachment.message}`,
            );
        }
    }
    return {
        reportsFound: reports.length,
        reportsAccepted,
        hasSindri,
        sindriAccepted,
    };
}

async function githubGet(github, path, waitForRetry) {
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
        if (
            delay === undefined ||
            (response.status !== 429 && response.status < 500)
        ) {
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

function artifactStep(job) {
    return job.steps?.find(
        (step) =>
            step.name === "Expect Mimir results artifact" &&
            step.conclusion === "success",
    );
}

function hasCopiedTimestamps(job) {
    return Date.parse(job.created_at) > Date.parse(job.completed_at);
}

function isCopiedExecution(copy, original) {
    const copyStep = artifactStep(copy);
    const originalStep = artifactStep(original);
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

async function listProducers(github, run, waitForRetry) {
    if (!Number.isSafeInteger(github.attempt) || github.attempt < 1) {
        throw new Error("Missing GitHub run attempt");
    }
    const submitName = "Mimir / submit Mimir results";
    const producerName =
        /^(gate|db|db tests with Turbo cache|reuse PR CI results|(browser|db|unit)-shard \([1-9]\d*\))$/u;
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
        if (attempt === github.attempt) {
            const submitJob = jobs.find(
                (job) =>
                    job.id === github.submissionJobId &&
                    job.run_id === github.runId,
            );
            if (!submitJob?.name.endsWith(` / ${submitName}`)) {
                throw new Error(
                    "Missing GitHub submission job in current attempt",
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
                (previous && isCopiedExecution(previous.job, job))
            ) {
                producers.set(job.name, { job, attempt });
            }
        }
        if (
            ![...producers.values()].some(
                ({ job }) => artifactStep(job) && hasCopiedTimestamps(job),
            )
        ) {
            break;
        }
    }
    return [...producers.values()].filter(({ job }) => artifactStep(job));
}

export async function submitMimirRun({
    github,
    destination,
    dspPin,
    waitForGitHubRetry = sleep,
}) {
    const warn = (message) =>
        warnMimir(message, destination.apiKey, github.token);
    const run = `/repos/${github.repository}/actions/runs/${github.runId}`;
    const [producers, artifacts] = await Promise.all([
        listProducers(github, run, waitForGitHubRetry),
        listRunItems(github, `${run}/artifacts`, "artifacts", waitForGitHubRetry),
    ]);

    const archives = new Map(
        artifacts
            .filter(
                (artifact) =>
                    !artifact.expired && Number.isSafeInteger(artifact.id),
            )
            .map((artifact) => [artifact.name, artifact]),
    );
    let withResults = 0;
    let accepted = 0;
    let failed = 0;
    for (const { job, attempt } of producers) {
        const name = `dsp-mimir-${attempt}-${job.id}`;
        const artifact = archives.get(name);
        if (!artifact) {
            warn(`Missing expected artifact ${name}`);
            failed++;
            continue;
        }

        const ci = {
            repository: github.repository,
            runId: github.runId,
            attempt,
            jobId: job.id,
            runnerName: job.runner_name,
            dspPin,
        };
        try {
            using temp = mkdtempDisposableSync(join(tmpdir(), "dsp-mimir-"));
            const archive = join(temp.path, "results.zip");
            const response = await githubGet(
                github,
                `/repos/${github.repository}/actions/artifacts/${artifact.id}/zip`,
                waitForGitHubRetry,
            );
            await pipeline(
                Readable.fromWeb(response.body),
                createWriteStream(archive),
            );
            const directory = join(temp.path, "data");
            // Python's ZIP extractor writes ordinary files, including entries
            // marked as symlinks. Artifact paths stay under this temp directory.
            execFileSync(
                "python3",
                ["-I", "-m", "zipfile", "-e", archive, directory],
                {
                    env: {},
                    stdio: "ignore",
                },
            );
            const { reportsFound, reportsAccepted, hasSindri, sindriAccepted } =
                await submitArchive(
                    destination,
                    directory,
                    ci,
                    job.head_sha,
                    github.branch,
                    warn,
                );
            console.log(
                `Mimir artifact ${name}: ${reportsFound} reports found, ${reportsAccepted} accepted, Sindri accepted: ${sindriAccepted ? "yes" : "no"}`,
            );
            if (reportsFound || hasSindri) {
                withResults++;
                if (
                    reportsAccepted === reportsFound &&
                    hasSindri === sindriAccepted
                ) {
                    accepted++;
                } else {
                    failed++;
                }
            }
        } catch (error) {
            failed++;
            console.log(
                `Mimir artifact ${name}: reports found unknown, 0 accepted, Sindri accepted: no`,
            );
            warn(
                `Could not process artifact ${name} for GitHub job ${job.id}: ${errorMessage(error)}`,
            );
        }
    }
    console.log(
        `Mimir accepted ${accepted} of ${withResults} artifacts with results`,
    );
    if (failed)
        throw new Error(`Mimir submission failed for ${failed} artifact(s)`);
}

if (import.meta.main) {
    try {
        await submitMimirRun({
            github: {
                api: process.env.GITHUB_API_URL,
                token: process.env.GH_TOKEN,
                repository: process.env.GITHUB_REPOSITORY,
                runId: Number(process.env.GITHUB_RUN_ID),
                attempt: Number(process.env.GITHUB_RUN_ATTEMPT),
                submissionJobId: Number(process.env.DSP_SUBMISSION_JOB_ID),
                branch:
                    process.env.GITHUB_HEAD_REF || process.env.GITHUB_REF_NAME,
            },
            destination: {
                apiKey: process.env.MIMIR_API_KEY,
                url: "https://mimir.emetaline.com",
            },
            dspPin: process.env.DSP_PIN,
        });
    } catch (error) {
        process.exitCode = 1;
        warnMimir(
            `Submission job ${process.env.DSP_SUBMISSION_JOB_ID}: ${errorMessage(error)}`,
            process.env.MIMIR_API_KEY,
            process.env.GH_TOKEN,
        );
    }
}
