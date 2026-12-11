import { Schema } from "effect";

import { mimirConfig } from "./config.ts";
import { count, positiveCount, relativePath, text, timestamp } from "./fields.ts";
import { report, reportCase } from "./report-schema.ts";

export const pushContract = 1;
export const pushEnvelope = Schema.Struct({ contract: count });

export const ciPushMetadata = Schema.Struct({
    repository: text.check(
        Schema.isPattern(/^[a-zA-Z0-9-]+\/[a-zA-Z0-9._-]+$(?![\s\S])/u),
    ),
    runId: positiveCount,
    attempt: positiveCount,
    jobId: Schema.optionalKey(positiveCount),
    runnerName: Schema.optionalKey(text),
    dspPin: Schema.optionalKey(text),
}).check(
    Schema.makeFilter(
        ({ jobId, runnerName }) =>
            jobId !== undefined ||
            runnerName !== undefined ||
            "Expected a GitHub job ID or runner name",
    ),
);

const envelope = {
    contract: Schema.Literal(pushContract),
    ci: Schema.optionalKey(ciPushMetadata),
};

const project = text.check(
    Schema.makeFilter(
        (id) => (id !== "." && id !== "..") || "Project ID cannot be . or ..",
    ),
);

// PostgreSQL text and jsonb reject NUL and lone surrogates.
function storableText(value: unknown): boolean {
    if (typeof value === "string")
        return value.isWellFormed() && !value.includes("\0");
    if (Array.isArray(value)) return value.every(storableText);
    if (typeof value === "object" && value !== null)
        return Object.values(value).every(storableText);
    return true;
}

export const reportPush = Schema.Struct({
    ...envelope,
    report,
    cases: Schema.Array(reportCase).check(
        Schema.makeFilter(
            (items) =>
                new Set(items.map((item) => item.key)).size === items.length ||
                "Case keys must be unique within a report",
        ),
    ),
}).check(
    Schema.makeFilter(
        (input) =>
            Schema.is(project)(input.report.project) ||
            "Project ID cannot be . or ..",
    ),
    Schema.makeFilter(
        (input) =>
            storableText(input) || "Text must be valid Unicode without NUL",
    ),
);

const attachmentId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));

export const reportPushResponse = Schema.Struct({
    attachments: Schema.Array(
        Schema.Struct({
            id: attachmentId,
            path: Schema.String,
            contentType: text,
            url: text,
        }),
    ),
});

export const attachmentStored = Schema.Struct({ id: attachmentId });

const checkKey = text.check(
    Schema.makeFilter(
        (key) =>
            storableText(key) || "Check key must be valid Unicode without NUL",
    ),
);
const optionalCheckKey = Schema.optionalKey(checkKey);
const optionalTimestamp = Schema.optionalKey(Schema.NullOr(timestamp));

// The two documents emitted by sindri quality --json-file.
export const sindriResults = Schema.Union([
    Schema.Struct({
        diagnostics: Schema.Array(
            Schema.Struct({
                checkKey: optionalCheckKey,
                tool: text,
                rule: text,
                severity: Schema.optionalKey(
                    Schema.Literals(["warning", "error"]),
                ),
                file: relativePath,
                line: positiveCount,
                column: Schema.optionalKey(positiveCount),
                message: Schema.String,
                importChain: Schema.optionalKey(Schema.Array(Schema.String)),
            }),
        ),
        commandViolations: Schema.Array(
            Schema.Struct({
                checkKey: optionalCheckKey,
                name: text,
                code: Schema.Int,
                output: Schema.String,
            }),
        ),
        toolFailures: Schema.Array(
            Schema.Struct({
                checkKey: optionalCheckKey,
                tool: text,
                message: Schema.String,
            }),
        ),
        exceptionCount: count,
        checks: Schema.Array(text),
        checkRuns: Schema.optionalKey(
            Schema.Array(
                Schema.Struct({
                    checkKey,
                    name: text,
                    startedAt: optionalTimestamp,
                    finishedAt: optionalTimestamp,
                }),
            ),
        ),
    }).check(
        Schema.makeFilter(
            ({ checkRuns, diagnostics, commandViolations, toolFailures }) => {
                if (checkRuns === undefined)
                    return (
                        [
                            ...diagnostics,
                            ...commandViolations,
                            ...toolFailures,
                        ].every(({ checkKey }) => checkKey === undefined) ||
                        "Check keys require a checkRuns inventory"
                    );
                const names = new Map(
                    checkRuns.map(({ checkKey, name }) => [checkKey, name]),
                );
                if (names.size !== checkRuns.length)
                    return "Check keys must be unique within checkRuns";
                const matches = (key: string | undefined, name: string) =>
                    key !== undefined && names.get(key) === name;
                return (
                    (diagnostics.every(({ checkKey, tool }) =>
                        matches(checkKey, tool),
                    ) &&
                        commandViolations.every(({ checkKey, name }) =>
                            matches(checkKey, name),
                        ) &&
                        toolFailures.every(({ checkKey, tool }) =>
                            matches(checkKey, tool),
                        )) ||
                    "Each finding must have a check key matching its display name in checkRuns"
                );
            },
        ),
    ),
    Schema.Struct({
        error: Schema.Struct({
            code: Schema.Literals([
                "CONFIG_ERROR",
                "USAGE_ERROR",
                "EXECUTION_ERROR",
            ]),
            message: Schema.String,
            file: Schema.optionalKey(Schema.String),
            path: Schema.optionalKey(Schema.String),
        }),
    }),
]);

export const sindriResultsPush = Schema.Struct({
    ...envelope,
    submissionId: text.check(Schema.isUUID()),
    project,
    name: text,
    sha: text,
    branch: text,
    modules: mimirConfig.fields.modules,
    results: sindriResults,
});

export type CiPushMetadata = typeof ciPushMetadata.Type;
export type ReportPush = typeof reportPush.Type;
export type SindriResultsPush = typeof sindriResultsPush.Type;
