import { Data, Effect, FileSystem, Path, Schema } from "effect";

import { caseTotals, foldCases } from "./report-cases.ts";
import { attempt, report, type Attempt } from "./report-schema.ts";

export class ReportReadError extends Data.TaggedError("ReportReadError")<{
    file: string;
    problem: string;
    cause?: unknown;
}> {
    override get message(): string {
        return `${this.file}: ${this.problem}`;
    }
}

const decodeReport = Schema.decodeUnknownEffect(Schema.fromJsonString(report));
const decodeAttempt = Schema.decodeUnknownEffect(attempt);

function writerAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (cause) {
        if (cause instanceof Error && "code" in cause) {
            if (cause.code === "ESRCH") return false;
            if (cause.code === "EPERM") return true;
        }
        throw cause;
    }
}

export const readReport = Effect.fnUntraced(function* (dir: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const reportFile = path.join(dir, "report.json");
    const casesFile = path.join(dir, "cases.jsonl");
    const lockFile = path.join(dir, ".lock");
    const readError = (file: string, cause: Error) =>
        new ReportReadError({ file, problem: cause.message, cause });
    const readMetadata = fs.readFileString(reportFile).pipe(
        Effect.flatMap(decodeReport),
        Effect.mapError((cause) => readError(reportFile, cause)),
    );

    let metadata = yield* readMetadata;
    const wasRunning = metadata.status === "running";
    if (wasRunning) {
        const lock = yield* fs.readFileString(lockFile).pipe(
            Effect.catchIf(
                (error) => error.reason._tag === "NotFound",
                () => Effect.succeed(null),
            ),
            Effect.mapError((cause) => readError(lockFile, cause)),
        );
        let ended = lock === null;
        if (lock !== null) {
            const pidText = lock.trim();
            const pid = Number(pidText);
            if (!/^\d+$/.test(pidText) || pid < 1 || pid > 0x7fffffff) {
                return yield* new ReportReadError({
                    file: lockFile,
                    problem: "Invalid writer pid",
                });
            }
            ended = !(yield* Effect.try({
                try: () => writerAlive(pid),
                catch: (cause) =>
                    new ReportReadError({
                        file: lockFile,
                        problem: `Could not check writer pid ${pid}`,
                        cause,
                    }),
            }));
        }
        if (ended) {
            // The writer may have closed since the first read: close publishes
            // report.json before it removes the lock and exits.
            metadata = yield* readMetadata;
            if (metadata.status === "running")
                metadata = { ...metadata, status: "interrupted" };
        }
    }

    const contents = yield* fs
        .readFileString(casesFile)
        .pipe(Effect.mapError((cause) => readError(casesFile, cause)));
    const lines = contents.split("\n");
    // A crash mid-append leaves a final fragment without its newline.
    lines.pop();
    const attempts: Attempt[] = [];
    for (const [index, line] of lines.entries()) {
        let value: unknown;
        try {
            value = JSON.parse(line);
        } catch (cause) {
            return yield* new ReportReadError({
                file: casesFile,
                problem: `Invalid JSON on line ${index + 1}`,
                cause,
            });
        }
        const item = yield* decodeAttempt(value).pipe(
            Effect.mapError(
                (cause) =>
                    new ReportReadError({
                        file: casesFile,
                        problem: `Line ${index + 1}: ${cause.message}`,
                        cause,
                    }),
            ),
        );
        attempts.push(item);
    }
    const cases = foldCases(attempts);
    return {
        report: wasRunning
            ? { ...metadata, totals: caseTotals(cases) }
            : metadata,
        cases,
    };
});
