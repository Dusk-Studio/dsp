import { execFileSync } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";

import { Clock, Data, Effect, FileSystem, Path, Schema, Semaphore } from "effect";

import { attachmentPath } from "./fields.ts";
import { caseTotals, foldCases } from "./report-cases.ts";
import {
    attempt,
    report,
    reportError,
    type Attempt,
    type Report,
    type ReportError,
} from "./report-schema.ts";

export class ReportWriteError extends Data.TaggedError("ReportWriteError")<{
    message: string;
    cause?: unknown;
}> {}

type OpenReportOptions = Pick<
    Report,
    "project" | "projectName" | "modules" | "note" | "planned"
> &
    Report["scope"] & { root: string; pr?: string };

type AttachInput = {
    kind:
        | Attempt["attachments"][number]["kind"]
        | Report["attachments"][number]["kind"];
} & ({ source: string } | { body: Uint8Array; extension: string });

const decodeReport = Schema.decodeUnknownEffect(report);
const decodeAttempt = Schema.decodeUnknownEffect(attempt);
const decodeError = Schema.decodeUnknownEffect(reportError);
const decodeAttachmentPath = Schema.decodeUnknownEffect(attachmentPath);
const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";

function gitSource(root: string, pr: string | undefined): Report["source"] {
    const git = (...args: string[]) =>
        execFileSync("git", args, {
            cwd: root,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
        });
    const [sha = "", subject = "", author = ""] = git(
        "log",
        "-1",
        "--format=%H%x00%s%x00%an",
    )
        .replace(/\n$/, "")
        .split("\0");
    return {
        sha,
        branch: git("rev-parse", "--abbrev-ref", "HEAD").trim(),
        // Earlier report folders are not source changes.
        dirty:
            git("status", "--porcelain", "-z", "--", ".", ":!.reports").length >
            0,
        subject,
        author,
        ...(pr === undefined ? {} : { pr }),
    };
}

function plainError(error: ReportError): ReportError {
    return {
        ...error,
        message: stripVTControlCharacters(error.message),
        ...(error.stack === undefined
            ? {}
            : { stack: stripVTControlCharacters(error.stack) }),
    };
}

export const openReport = Effect.fnUntraced(function* (
    options: OpenReportOptions,
) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = path.resolve(options.root);
    const startedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
    const day = startedAt.slice(0, 10).replaceAll("-", "");
    const time = startedAt.slice(11, 19).replaceAll(":", "");
    const suffix = Array.from({ length: 4 }, () =>
        alphabet.charAt(randomInt(alphabet.length)),
    ).join("");
    const id = `${day}-${time}-${options.kind}-${suffix}`;
    const directory = path.join(root, ".reports", id);
    const lockFile = path.join(directory, ".lock");
    const casesFile = path.join(directory, "cases.jsonl");
    const reportFile = path.join(directory, "report.json");
    const source = yield* Effect.try({
        try: () => gitSource(root, options.pr),
        catch: (cause) =>
            new ReportWriteError({
                message: `Could not read Git source for ${root}`,
                cause,
            }),
    });
    let metadata = yield* decodeReport({
        schemaVersion: 1,
        project: options.project,
        projectName: options.projectName,
        id,
        ...(options.note === undefined ? {} : { note: options.note }),
        startedAt,
        endedAt: null,
        status: "running",
        source,
        scope: {
            kind: options.kind,
            groups: options.groups,
            files: options.files,
            command: options.command,
        },
        ...(options.planned === undefined ? {} : { planned: options.planned }),
        modules: options.modules,
        errors: [],
        attachments: [],
        totals: caseTotals([]),
    }).pipe(
        Effect.mapError(
            (cause) => new ReportWriteError({ message: cause.message, cause }),
        ),
    );

    const writeError = (cause: Error) =>
        cause instanceof ReportWriteError
            ? cause
            : new ReportWriteError({
                  message: `${directory}: ${cause.message}`,
                  cause,
              });
    // Rewrite report.json whole, so a reader never sees half of it.
    const publish = (next: Report) =>
        Effect.gen(function* () {
            const temporary = `${reportFile}.tmp`;
            yield* fs.writeFileString(temporary, `${JSON.stringify(next)}\n`);
            yield* fs.rename(temporary, reportFile);
            metadata = next;
        });

    yield* Effect.gen(function* () {
        yield* fs.makeDirectory(path.dirname(directory), { recursive: true });
        // Fails if the id is taken, so a same-second twin never overwrites a report.
        yield* fs.makeDirectory(directory);
        yield* fs.makeDirectory(path.join(directory, "attachments"));
        yield* fs.writeFileString(lockFile, `${process.pid}\n`);
        yield* fs.writeFileString(casesFile, "");
        yield* publish(metadata);
    }).pipe(Effect.mapError(writeError));

    const gate = yield* Semaphore.make(1);
    const attempts: Attempt[] = [];
    const requireRunning = () =>
        metadata.status === "running"
            ? Effect.void
            : new ReportWriteError({ message: `Report ${directory} is closed` });

    const append = (input: typeof attempt.Encoded) =>
        gate.withPermit(
            Effect.gen(function* () {
                yield* requireRunning();
                const decoded = yield* decodeAttempt(input);
                const item = decoded.error
                    ? { ...decoded, error: plainError(decoded.error) }
                    : decoded;
                yield* fs.writeFileString(
                    casesFile,
                    `${JSON.stringify(item)}\n`,
                    {
                        flag: "a",
                    },
                );
                attempts.push(item);
            }).pipe(Effect.uninterruptible, Effect.mapError(writeError)),
        );

    const attach = (input: AttachInput) =>
        gate.withPermit(
            Effect.gen(function* () {
                yield* requireRunning();
                const extension =
                    "source" in input
                        ? path.extname(input.source)
                        : `.${input.extension.replace(/^\./, "")}`;
                const relative = yield* decodeAttachmentPath(
                    `attachments/${randomUUID()}${extension}`,
                );
                const target = path.join(directory, relative);
                if ("source" in input) yield* fs.copyFile(input.source, target);
                else yield* fs.writeFile(target, input.body);
                if (input.kind === "coverage")
                    yield* publish({
                        ...metadata,
                        attachments: [
                            ...metadata.attachments,
                            { kind: "coverage", path: relative },
                        ],
                    });
                return relative;
            }).pipe(Effect.uninterruptible, Effect.mapError(writeError)),
        );

    const error = (input: typeof reportError.Encoded) =>
        gate.withPermit(
            Effect.gen(function* () {
                yield* requireRunning();
                const decoded = yield* decodeError(input);
                yield* publish({
                    ...metadata,
                    errors: [...metadata.errors, plainError(decoded)],
                });
            }).pipe(Effect.uninterruptible, Effect.mapError(writeError)),
        );

    const close = ({ interrupted = false }: { interrupted?: boolean } = {}) =>
        gate.withPermit(
            Effect.gen(function* () {
                if (metadata.status === "running") {
                    const totals = caseTotals(foldCases(attempts));
                    const endedAt = new Date(
                        yield* Clock.currentTimeMillis,
                    ).toISOString();
                    yield* publish({
                        ...metadata,
                        endedAt,
                        status: interrupted
                            ? "interrupted"
                            : totals.failed > 0 || metadata.errors.length > 0
                              ? "failed"
                              : "passed",
                        totals,
                    });
                }
                yield* fs.remove(lockFile, { force: true });
            }).pipe(Effect.uninterruptible, Effect.mapError(writeError)),
        );

    return { id, directory, append, attach, error, close };
});
