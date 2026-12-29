import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { mimirConfig, pushReport, pushSindriResults } from "@dusk/test-artifacts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Schema } from "effect";

import {
    handoffKey,
    listHandoffProducers,
    restoredMimirEntry,
} from "./ci-cache.mjs";

export const mimirIngestOrigin = "https://mimir.infuturistic.com";

const decodeConfig = Schema.decodeUnknownSync(
    Schema.fromJsonString(mimirConfig),
    { onExcessProperty: "error" },
);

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
            effect.pipe(Effect.provide(NodeServices.layer)),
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
    }
    return {
        reportsFound: reports.length,
        reportsAccepted,
        hasSindri,
        sindriAccepted,
    };
}

export async function submitMimirRun({
    github,
    destination,
    dspPin,
    restore = restoredMimirEntry,
    waitForGitHubRetry = sleep,
}) {
    const warn = (message) =>
        warnMimir(message, destination.apiKey, github.token);
    const producers = await listHandoffProducers(
        github,
        "mimir",
        waitForGitHubRetry,
    );
    let withResults = 0;
    let accepted = 0;
    let failed = 0;
    for (const { job, attempt } of producers) {
        const name = handoffKey(github.runId, attempt, `mimir-${job.id}`);
        const ci = {
            repository: github.repository,
            runId: github.runId,
            attempt,
            jobId: job.id,
            runnerName: job.runner_name,
            dspPin,
        };
        try {
            const directory = await restore(name);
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
                `Mimir cache ${name}: ${reportsFound} reports found, ${reportsAccepted} accepted, Sindri accepted: ${sindriAccepted ? "yes" : "no"}`,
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
                `Mimir cache ${name}: reports found unknown, 0 accepted, Sindri accepted: no`,
            );
            warn(
                `Could not process cache ${name} for GitHub job ${job.id}: ${errorMessage(error)}`,
            );
        }
    }
    console.log(
        `Mimir accepted ${accepted} of ${withResults} caches with results`,
    );
    if (failed) throw new Error(`Mimir submission failed for ${failed} cache(s)`);
}

if (import.meta.main) {
    try {
        const source = Number(process.env.DSP_SOURCE_RUN);
        await submitMimirRun({
            github: {
                api: process.env.GITHUB_API_URL,
                token: process.env.GH_TOKEN,
                repository: process.env.GITHUB_REPOSITORY,
                detached: Boolean(source),
                runId: source || Number(process.env.GITHUB_RUN_ID),
                attempt: Number(
                    source
                        ? process.env.DSP_SOURCE_ATTEMPT
                        : process.env.GITHUB_RUN_ATTEMPT,
                ),
                submissionJobId: Number(process.env.DSP_SUBMISSION_JOB_ID),
                branch:
                    process.env.DSP_SOURCE_BRANCH ||
                    process.env.GITHUB_HEAD_REF ||
                    process.env.GITHUB_REF_NAME,
            },
            destination: {
                apiKey: process.env.MIMIR_API_KEY,
                url: mimirIngestOrigin,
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
