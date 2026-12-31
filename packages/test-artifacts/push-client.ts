import { Data, Effect, FileSystem, Path, Schedule, Schema } from "effect";

import { attachmentPath } from "./fields.ts";
import {
    pushContract,
    reportPush,
    reportPushResponse,
    sindriResultsPush,
    type CiPushMetadata,
    type SindriResultsPush,
} from "./push-schema.ts";
import { readReport } from "./report-reader.ts";
import type { Report } from "./report-schema.ts";

export class PushError extends Data.TaggedError("PushError")<{
    message: string;
    status?: number;
    retryable?: boolean;
}> {}

export interface PushDestination {
    url: string;
    apiKey: string;
}

export interface PushSnapshot {
    status: Report["status"];
    caseCount: number;
    link: string;
    pendingAttachments: readonly { path: string; message: string }[];
}

const isApiError = Schema.is(Schema.Struct({ error: Schema.String }));
const isAttachmentPath = Schema.is(attachmentPath);
const decodeReportPush = Schema.decodeUnknownEffect(reportPush, {
    reportInput: false,
});
const decodeSindriPush = Schema.decodeUnknownEffect(sindriResultsPush, {
    reportInput: false,
});
const decodeResponse = Schema.decodeUnknownEffect(
    Schema.fromJsonString(reportPushResponse),
    { reportInput: false },
);

function httpUrl(value: string) {
    const url = URL.parse(value);
    return url?.protocol === "https:" || url?.protocol === "http:" ? url : null;
}

function baseUrl(value: string) {
    const url = httpUrl(value);
    if (!url || url.username || url.password || /[?#]/u.test(url.href))
        return Effect.fail(
            new PushError({
                message:
                    "Expected a Mimir HTTP(S) URL without credentials, query or fragment",
            }),
        );
    return Effect.succeed(url.href.replace(/\/+$/u, ""));
}

const hasNetworkCode = Schema.is(Schema.Struct({ code: Schema.String }));

function networkFailure(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    const code = hasNetworkCode(error) ? error.code : undefined;
    return (
        [
            "ECONNREFUSED",
            "ECONNRESET",
            "ENETUNREACH",
            "EHOSTUNREACH",
            "EAI_AGAIN",
            "ENOTFOUND",
            "EPIPE",
            "UND_ERR_SOCKET",
        ].includes(code ?? "") ||
        (error.cause instanceof Error && networkFailure(error.cause))
    );
}

// Keep fetch and the complete response body inside one interruptible operation.
const request = Effect.fnUntraced(function* (
    url: string,
    init: RequestInit,
    stage: string,
    seconds: number,
) {
    return yield* Effect.tryPromise({
        try: async (signal) => {
            const response = await fetch(url, {
                ...init,
                redirect: "error",
                signal,
            });
            const text = await response.text();
            if (!response.ok) {
                let problem: unknown;
                try {
                    problem = JSON.parse(text);
                } catch {
                    problem = null;
                }
                throw new PushError({
                    message: `${stage}: ${isApiError(problem) ? problem.error : `HTTP ${response.status}`}`,
                    status: response.status,
                    retryable:
                        response.status === 429 ||
                        (response.status >= 500 && response.status < 600),
                });
            }
            return text;
        },
        catch: (error) =>
            error instanceof PushError
                ? error
                : new PushError({
                      message: `${stage}: could not complete request or read response body`,
                      retryable: networkFailure(error),
                  }),
    }).pipe(
        Effect.timeoutOrElse({
            duration: `${seconds} seconds`,
            orElse: () =>
                Effect.fail(
                    new PushError({
                        message: `${stage}: timed out after ${seconds}s`,
                    }),
                ),
        }),
        Effect.retry({
            times: 2,
            schedule: Schedule.exponential("1 second"),
            while: (error) => error.retryable === true,
        }),
    );
});

function post(base: string, apiKey: string, route: string, body: unknown) {
    return request(
        base + route,
        {
            method: "POST",
            headers: { "x-api-key": apiKey, "content-type": "application/json" },
            body: JSON.stringify(body),
        },
        `Mimir POST ${route}`,
        30,
    );
}

const uploadAttachment = Effect.fnUntraced(function* (
    base: string,
    apiKey: string,
    directory: string,
    item: (typeof reportPushResponse.Type)["attachments"][number],
) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (!isAttachmentPath(item.path))
        return yield* new PushError({ message: "Invalid attachment path" });
    const file = yield* fs.realPath(path.resolve(directory, item.path));
    if (!file.startsWith(path.join(directory, "attachments") + path.sep))
        return yield* new PushError({
            message: "File is outside the report's attachments directory",
        });
    if ((yield* fs.stat(file)).type !== "File")
        return yield* new PushError({
            message: "Attachment is not a regular file",
        });
    const url = httpUrl(item.url);
    if (!url || url.username || url.password)
        return yield* new PushError({ message: "Invalid signed upload URL" });
    const bytes = yield* fs.readFile(file);
    yield* request(
        item.url,
        {
            method: "PUT",
            headers: { "content-type": item.contentType },
            body: new Uint8Array(bytes),
        },
        "Attachment PUT",
        60,
    );
    yield* post(base, apiKey, "/api/reports/attachments/stored", { id: item.id });
});

export const pushReport = Effect.fnUntraced(function* (
    { url, apiKey }: PushDestination,
    options: {
        directory: string;
        ci?: CiPushMetadata;
        follow?: boolean;
        onSnapshot?: (snapshot: PushSnapshot) => void;
    },
) {
    const fs = yield* FileSystem.FileSystem;
    const base = yield* baseUrl(url);
    const directory = yield* fs.realPath(options.directory);
    for (;;) {
        const input = yield* readReport(directory);
        const body = yield* decodeReportPush({
            contract: pushContract,
            ...input,
            // Test titles can contain literal NUL, which PostgreSQL rejects.
            cases: input.cases.map((item) => ({
                ...item,
                title: item.title.map((title) =>
                    title.replaceAll("\0", "\\0").toWellFormed(),
                ),
            })),
            ...(options.ci === undefined ? {} : { ci: options.ci }),
        }).pipe(
            Effect.mapError(
                (cause) =>
                    new PushError({
                        message: `Invalid report push: ${cause.message}`,
                    }),
            ),
        );
        const response = yield* post(base, apiKey, "/api/reports", body);
        const { attachments } = yield* decodeResponse(response).pipe(
            Effect.mapError(
                (cause) =>
                    new PushError({
                        message: `Invalid Mimir report response: ${cause.message}`,
                    }),
            ),
        );
        const failures = yield* Effect.forEach(
            attachments,
            (item) =>
                uploadAttachment(base, apiKey, directory, item).pipe(
                    Effect.as(undefined),
                    Effect.catch((error) =>
                        Effect.succeed({
                            path: item.path,
                            message: error.message,
                        }),
                    ),
                ),
            { concurrency: 4 },
        );
        const pendingAttachments = failures.filter((item) => item !== undefined);
        const { status, project, id } = body.report;
        const snapshot: PushSnapshot = {
            status,
            caseCount: body.cases.length,
            link: `${base}/p/${encodeURIComponent(project)}/r/${encodeURIComponent(id)}`,
            pendingAttachments,
        };
        options.onSnapshot?.(snapshot);
        if (pendingAttachments.length)
            return yield* new PushError({
                message: `${pendingAttachments.length} pending attachment(s): ${pendingAttachments.map((item) => `${item.path}: ${item.message}`).join("; ")}`,
            });
        if (!options.follow || status !== "running") return snapshot;
        yield* Effect.sleep("3 seconds");
    }
});

export const pushSindriResults = Effect.fnUntraced(function* (
    { url, apiKey }: PushDestination,
    input: Omit<SindriResultsPush, "contract" | "results"> & { results: unknown },
) {
    const base = yield* baseUrl(url);
    const body = yield* decodeSindriPush({
        ...input,
        contract: pushContract,
    }).pipe(
        Effect.mapError(
            (cause) =>
                new PushError({
                    message: `Invalid Sindri results push: ${cause.message}`,
                }),
        ),
    );
    yield* post(base, apiKey, "/api/sindri-results", body);
});
