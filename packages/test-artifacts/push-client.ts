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

const post = Effect.fnUntraced(function* (
    base: string,
    apiKey: string,
    route: string,
    body: unknown,
) {
    const response = yield* Effect.tryPromise({
        try: (signal) =>
            fetch(base + route, {
                method: "POST",
                headers: {
                    "x-api-key": apiKey,
                    "content-type": "application/json",
                },
                redirect: "error",
                body: JSON.stringify(body),
                signal,
            }),
        catch: () =>
            new PushError({
                message: `Cannot reach Mimir at ${base} (${route})`,
            }),
    });
    if (response.ok) return response;
    const problem: unknown = yield* Effect.promise(() =>
        response.json().catch(() => null),
    );
    return yield* new PushError({
        message: isApiError(problem)
            ? problem.error
            : `Mimir returned HTTP ${response.status} (${route})`,
        status: response.status,
    });
});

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
    const response = yield* Effect.tryPromise({
        try: (signal) =>
            fetch(item.url, {
                method: "PUT",
                headers: { "content-type": item.contentType },
                body: new Uint8Array(bytes),
                redirect: "error",
                signal,
            }),
        catch: () =>
            new PushError({ message: "Could not reach attachment storage" }),
    });
    if (!response.ok)
        return yield* new PushError({
            message: `Storage returned HTTP ${response.status}`,
            status: response.status,
        });
    yield* post(base, apiKey, "/api/reports/attachments/stored", {
        id: item.id,
    }).pipe(
        Effect.retry({
            times: 1,
            schedule: Schedule.spaced("1 second"),
            while: ({ status }) =>
                status === undefined || status === 429 || status >= 500,
        }),
    );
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
        const { attachments } = yield* Effect.tryPromise({
            try: () => response.text(),
            catch: () =>
                new PushError({
                    message: "Could not read Mimir report response",
                }),
        }).pipe(
            Effect.flatMap(decodeResponse),
            Effect.mapError(
                (cause) =>
                    new PushError({
                        message: `Invalid Mimir report response: ${cause.message}`,
                    }),
            ),
        );
        const pendingAttachments: { path: string; message: string }[] = [];
        for (const item of attachments) {
            yield* uploadAttachment(base, apiKey, directory, item).pipe(
                Effect.catch((error) =>
                    Effect.sync(() => {
                        pendingAttachments.push({
                            path: item.path,
                            message:
                                error instanceof PushError &&
                                error.status !== undefined
                                    ? `HTTP ${error.status}: ${error.message}`
                                    : error.message,
                        });
                    }),
                ),
            );
        }
        const { status, project, id } = body.report;
        const snapshot: PushSnapshot = {
            status,
            caseCount: body.cases.length,
            link: `${base}/p/${encodeURIComponent(project)}/r/${encodeURIComponent(id)}`,
            pendingAttachments,
        };
        options.onSnapshot?.(snapshot);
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
