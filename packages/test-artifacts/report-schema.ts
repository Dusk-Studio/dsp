import { Schema } from "effect";

import {
    attachmentPath,
    count,
    duration,
    positiveCount,
    relativePath,
    text,
    timestamp,
} from "./fields.ts";

export const reportKind = Schema.Literals(["unit", "db", "browser", "recording"]);
export const reportId = Schema.String.check(
    Schema.isPattern(
        /^\d{8}-\d{6}-(?:unit|db|browser|recording)-[a-z0-9]{4}(?![\s\S])/u,
    ),
);
export const reportError = Schema.Struct({
    message: Schema.String,
    stack: Schema.optionalKey(Schema.String),
    location: Schema.optionalKey(
        Schema.Struct({ file: text, line: positiveCount, column: positiveCount }),
    ),
});
export const attachment = Schema.Union([
    Schema.Struct({
        kind: Schema.Literals(["screenshot", "trace"]),
        path: attachmentPath,
        actor: Schema.optionalKey(text),
    }),
    Schema.Struct({
        kind: Schema.Literal("clip"),
        path: attachmentPath,
        actor: text,
        startedAt: timestamp,
    }),
]);
const coverage = Schema.Struct({
    kind: Schema.Literal("coverage"),
    path: attachmentPath,
});
const outcome = Schema.Literals(["passed", "failed", "skipped"]);

export const attempt = Schema.Struct({
    key: text,
    /** Describe path followed by the test name. */
    title: Schema.Array(text).check(Schema.isMinLength(1)),
    file: relativePath,
    module: text,
    /** The first attempt is numbered 1. */
    attempt: positiveCount,
    outcome,
    durationMs: duration,
    error: Schema.optionalKey(reportError),
    actors: Schema.optionalKey(Schema.Array(text)),
    steps: Schema.optionalKey(
        Schema.Array(
            Schema.Struct({
                actor: text,
                title: text,
                startedAt: timestamp,
                durationMs: duration,
                outcome: Schema.Literals(["passed", "failed"]),
            }),
        ),
    ),
    attachments: Schema.Array(attachment),
});
export const reportCase = Schema.Struct({
    ...attempt.fields,
    outcome: Schema.Literals(["passed", "failed", "skipped", "flaky"]),
    /** Earlier attempts in the order they were written. */
    attempts: Schema.Array(attempt),
});

export const report = Schema.Struct({
    schemaVersion: Schema.Literal(1),
    project: text,
    projectName: text,
    id: reportId,
    /** Optional note from whoever started the run. */
    note: Schema.optionalKey(Schema.String),
    startedAt: timestamp,
    endedAt: Schema.NullOr(timestamp),
    status: Schema.Literals(["running", "passed", "failed", "interrupted"]),
    source: Schema.Struct({
        sha: text,
        branch: text,
        dirty: Schema.Boolean,
        pr: Schema.optionalKey(text),
        subject: Schema.String,
        author: Schema.String,
    }),
    scope: Schema.Struct({
        kind: reportKind,
        groups: Schema.Array(Schema.String),
        files: Schema.Array(Schema.String),
        command: Schema.String,
    }),
    /** Number of selected tests when known at startup. */
    planned: Schema.optionalKey(count),
    /** Module names as they were when the run started. */
    modules: Schema.Array(Schema.Struct({ id: text, name: text })),
    /** Failures outside an individual attempt, such as a crashed worker. */
    errors: Schema.Array(reportError),
    attachments: Schema.Array(coverage),
    /** Passed excludes flaky. The four counts sum to the case count. */
    totals: Schema.Struct({
        passed: count,
        failed: count,
        flaky: count,
        skipped: count,
    }),
});

export type Report = typeof report.Type;
export type Attempt = typeof attempt.Type;
export type Attachment = typeof attachment.Type;
export type ReportError = typeof reportError.Type;
export type Case = typeof reportCase.Type;
