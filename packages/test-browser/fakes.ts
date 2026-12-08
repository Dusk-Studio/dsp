import { createHash } from "node:crypto";
import {
    createServer,
    validateHeaderName,
    validateHeaderValue,
    type IncomingMessage,
    type ServerResponse,
} from "node:http";
import { createServer as createSecureServer } from "node:https";
import type { Socket } from "node:net";

import type * as NodeServices from "@effect/platform-node/NodeServices";
import { Data, Effect } from "effect";

import { isRecord, isStringRecord } from "./payload.ts";

const bodyLimit = 8 * 1024 * 1024;
const storageLimit = 64 * 1024 * 1024;
const stateLimit = 32 * 1024 * 1024;
const queueLimit = 1_000;
const logLimit = 1_000;
const objectLimit = 10_000;

export type StubResponse = {
    method: string;
    /** Exact pathname, without a query or fragment. Control and health paths are reserved. */
    path: string;
    status?: number;
    headers?: Record<string, string>;
    body?: unknown;
    /** Canonical base64. Binary takes precedence over body. */
    binary?: string;
    /** Positive integer, at most 1,000,000. Defaults to one response. */
    times?: number;
    /** Hold the response until release(name). Names may group concurrent responses. */
    hold?: string;
    /** Destroy the socket after recording the request, without sending a response. */
    disconnect?: boolean;
};

export type StubControl = {
    queue(scripts: StubResponse[]): Effect.Effect<void, StubControlError>;
    requests(): Effect.Effect<StubRequest[], StubControlError>;
    /** Clear scripts and logs and disconnect pending held responses. */
    reset(): Effect.Effect<void, StubControlError>;
    /** Release all current responses with this hold name. Returns the released count. */
    release(name: string): Effect.Effect<number, StubControlError>;
};

type StubTls = { key: string | Buffer; cert: string | Buffer };

export type StubRequest = {
    method: string;
    /** Pathname and query as received. */
    path: string;
    headers: Record<string, string>;
    /** Exact received bytes. Decode explicitly when text is needed. */
    body: Uint8Array;
    /** Responder failure message, capped at 4096 characters. */
    error?: string;
};

export type StubReply =
    | { disconnect: true }
    | {
          disconnect?: false;
          status: number;
          headers?: Record<string, string>;
          /** Uint8Array bodies are exact bytes; other values are JSON-encoded. */
          body?: unknown;
      };

function snapshotRequest(request: StubRequest): StubRequest {
    return {
        ...request,
        headers: { ...request.headers },
        body: new Uint8Array(request.body),
    };
}

class HttpFailure extends Error {
    readonly status: number;

    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

function json(response: ServerResponse, status: number, body: unknown) {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
}

function readBody(
    request: IncomingMessage,
    maxBodyBytes = bodyLimit,
): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        const clean = () => {
            request.off("data", data);
            request.off("end", end);
            request.off("aborted", aborted);
            request.off("error", failed);
        };
        const failed = (error: Error) => {
            clean();
            reject(error);
        };
        const aborted = () =>
            failed(new HttpFailure(400, "Request body aborted"));
        const end = () => {
            clean();
            resolve(Buffer.concat(chunks, size));
        };
        const data = (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxBodyBytes) {
                failed(
                    new HttpFailure(
                        413,
                        `Request body exceeds ${maxBodyBytes} bytes`,
                    ),
                );
                request.resume();
                return;
            }
            chunks.push(chunk);
        };
        request.on("data", data);
        request.once("end", end);
        request.once("aborted", aborted);
        request.once("error", failed);
    });
}

class FakeListenError extends Data.TaggedError("FakeListenError")<{
    message: string;
    cause: unknown;
}> {}

class StorageFakeError extends Data.TaggedError("StorageFakeError")<{
    message: string;
    cause?: unknown;
}> {}

class StubConfigurationError extends Data.TaggedError("StubConfigurationError")<{
    message: string;
}> {}

class StubReplyError extends Data.TaggedError("StubReplyError")<{
    message: string;
}> {}

export class StubControlError extends Data.TaggedError("StubControlError")<{
    message: string;
    cause?: unknown;
}> {}

function fakeMessage(cause: unknown) {
    return cause instanceof Error ? cause.message : "HTTP fake failed";
}

function stubControlError(cause: unknown) {
    return cause instanceof StubControlError
        ? cause
        : new StubControlError({ message: fakeMessage(cause), cause });
}

/** The native server owns socket shutdown, including TLS and held requests. */
const listen = (
    port: number | undefined,
    handle: (
        request: IncomingMessage,
        response: ServerResponse,
        url: URL,
    ) => Promise<void>,
    tls?: StubTls,
) =>
    Effect.acquireRelease(
        Effect.tryPromise({
            try: () => listenNative(port, handle, tls),
            catch: (cause) =>
                new FakeListenError({ message: fakeMessage(cause), cause }),
        }),
        (server) => Effect.promise(() => server.close()),
    ).pipe(Effect.map(({ url }) => ({ url })));

async function listenNative(
    port: number | undefined,
    handle: (
        request: IncomingMessage,
        response: ServerResponse,
        url: URL,
    ) => Promise<void>,
    tls?: StubTls,
): Promise<{ url: string; close(): Promise<void> }> {
    if (
        port !== undefined &&
        (!Number.isInteger(port) || port < 0 || port > 65_535)
    ) {
        throw new TypeError("Port must be an integer from 0 through 65535");
    }
    const sockets = new Set<Socket>();
    const pending = new Set<Promise<void>>();
    const listener = (request: IncomingMessage, response: ServerResponse) => {
        request.on("error", () => {});
        const handling = (async () => {
            try {
                const url = new URL(request.url ?? "/", "http://127.0.0.1");
                await handle(request, response, url);
                request.resume();
            } catch (error) {
                request.resume();
                if (response.destroyed) return;
                if (response.headersSent) {
                    response.destroy();
                    return;
                }
                const status = error instanceof HttpFailure ? error.status : 400;
                if (status === 413) response.setHeader("connection", "close");
                json(response, status, {
                    error:
                        error instanceof Error
                            ? error.message
                            : "Invalid request",
                });
            }
        })();
        pending.add(handling);
        void handling.then(
            () => pending.delete(handling),
            () => {
                pending.delete(handling);
                response.destroy();
            },
        );
    };
    const server = tls
        ? createSecureServer({ ...tls, maxHeaderSize: 16 * 1024 }, listener)
        : createServer({ maxHeaderSize: 16 * 1024 }, listener);
    server.requestTimeout = 10_000;
    server.headersTimeout = 10_000;
    server.timeout = 10_000;
    server.keepAliveTimeout = 1_000;
    server.on("connection", (socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
    });
    server.on("clientError", (_error, socket) => {
        if (socket.writable)
            socket.end(
                "HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
            );
        else socket.destroy();
    });
    await new Promise<void>((resolve, reject) => {
        const failed = (error: Error) => reject(error);
        server.once("error", failed);
        server.listen(port ?? 0, "127.0.0.1", () => {
            server.off("error", failed);
            resolve();
        });
    });
    const address = server.address();
    if (address === null || typeof address === "string")
        throw new Error("HTTP fake has no TCP address");
    let closing: Promise<void> | undefined;
    return {
        url: `${tls ? "https" : "http"}://127.0.0.1:${address.port}`,
        close() {
            closing ??= new Promise<void>((resolve, reject) => {
                server.close((error) => {
                    void Promise.allSettled(pending).then(() =>
                        error ? reject(error) : resolve(),
                    );
                });
                for (const socket of sockets) socket.destroy();
            });
            return closing;
        },
    };
}

function xml(value: string): string {
    return value.replace(
        /[&<>"'\r\n]/g,
        (character) =>
            ({
                "&": "&amp;",
                "<": "&lt;",
                ">": "&gt;",
                '"': "&quot;",
                "'": "&apos;",
                "\r": "&#13;",
                "\n": "&#10;",
            })[character]!,
    );
}

function storageError(
    response: ServerResponse,
    status: number,
    code: string,
    message: string,
) {
    response.writeHead(status, { "content-type": "application/xml" });
    response.end(
        `<Error><Code>${code}</Code><Message>${xml(message)}</Message></Error>`,
    );
}

type StoredObject = {
    body: Buffer;
    metadata: Record<string, string>;
    contentType: string;
    etag: string;
    modified: string;
};

/**
 * In-memory path-style S3 for any bucket, bound to 127.0.0.1 with an ephemeral port by default.
 * Supports PUT, CopyObject, GET with one byte range, HEAD, DELETE, and ListObjectsV2.
 * Buckets exist on demand. Presigned query parameters are accepted without authentication.
 * No multipart, versions, ACLs, conditional requests, or signature validation.
 * Limits: 8 MiB per request by default, configurable up to 64 MiB.
 * 64 MiB stored bodies, 10,000 objects, 1,000 entries per list page.
 * /health is reserved. reset clears objects synchronously; close also destroys active sockets.
 */
export const startObjectStorage = Effect.fnUntraced(function* ({
    port,
    maxBodyBytes = bodyLimit,
}: { port?: number; maxBodyBytes?: number } = {}) {
    if (
        !Number.isInteger(maxBodyBytes) ||
        maxBodyBytes <= 0 ||
        maxBodyBytes > storageLimit
    )
        return yield* new StorageFakeError({
            message: "maxBodyBytes must be a positive integer at most 67108864",
        });
    const buckets = new Map<string, Map<string, StoredObject>>();
    let bytes = 0;
    let count = 0;
    const server = yield* listen(port, async (request, response, url) => {
        response.setHeader("access-control-allow-origin", "*");
        response.setHeader(
            "access-control-allow-methods",
            "GET, HEAD, PUT, DELETE, OPTIONS",
        );
        response.setHeader("access-control-allow-headers", "*");
        response.setHeader(
            "access-control-expose-headers",
            "ETag, Content-Length, Content-Range, Accept-Ranges, Last-Modified",
        );
        if (request.method === "OPTIONS") {
            response.writeHead(204).end();
            return;
        }
        if (url.pathname === "/health" && request.method === "GET") {
            response.writeHead(200).end("ok");
            return;
        }
        const parts = /^\/([^/]+)(?:\/(.*))?$/.exec(url.pathname);
        if (!parts) {
            storageError(
                response,
                400,
                "InvalidURI",
                "Expected /bucket/key or /bucket?list-type=2",
            );
            return;
        }
        const bucket = decodeURIComponent(parts[1]!);
        const key = decodeURIComponent(parts[2] ?? "");
        const objects = buckets.get(bucket);
        if (
            !key &&
            request.method === "GET" &&
            url.searchParams.get("list-type") === "2"
        ) {
            listObjects(response, url, bucket, objects ?? new Map());
            return;
        }
        if (
            !key ||
            !["PUT", "GET", "HEAD", "DELETE"].includes(request.method ?? "") ||
            ["uploadId", "uploads", "versionId", "acl"].some((query) =>
                url.searchParams.has(query),
            )
        ) {
            storageError(
                response,
                501,
                "NotImplemented",
                "This storage operation is not supported",
            );
            return;
        }
        const object = objects?.get(key);
        if (request.method === "PUT") {
            let body = await readBody(request, maxBodyBytes);
            let contentType =
                request.headers["content-type"] ?? "application/octet-stream";
            let metadata = Object.fromEntries(
                Object.entries(request.headers).filter(
                    (entry): entry is [string, string] =>
                        entry[0].startsWith("x-amz-meta-") &&
                        typeof entry[1] === "string",
                ),
            );
            const copySource = request.headers["x-amz-copy-source"];
            if (copySource !== undefined) {
                let sourceBucket: string;
                let sourceKey: string;
                try {
                    if (
                        typeof copySource !== "string" ||
                        /[?#]/u.test(copySource)
                    )
                        throw new StorageFakeError({
                            message: "Copy source must encode bucket/key",
                        });
                    const source = /^\/?([A-Za-z0-9._-]+)\/(.+)$/su.exec(
                        decodeURIComponent(copySource),
                    );
                    if (!source)
                        throw new StorageFakeError({
                            message: "Copy source must encode bucket/key",
                        });
                    sourceBucket = source[1]!;
                    sourceKey = source[2]!;
                } catch {
                    storageError(
                        response,
                        400,
                        "InvalidArgument",
                        "Copy source must encode bucket/key",
                    );
                    return;
                }
                const directive =
                    request.headers["x-amz-metadata-directive"] ?? "COPY";
                if (directive !== "COPY" && directive !== "REPLACE") {
                    storageError(
                        response,
                        400,
                        "InvalidArgument",
                        "Metadata directive must be COPY or REPLACE",
                    );
                    return;
                }
                const source = buckets.get(sourceBucket)?.get(sourceKey);
                if (!source) {
                    storageError(
                        response,
                        404,
                        "NoSuchKey",
                        "Copy source not found",
                    );
                    return;
                }
                body = Buffer.from(source.body);
                if (directive === "COPY") {
                    contentType = source.contentType;
                    metadata = { ...source.metadata };
                }
            }
            const etag = `"${createHash("md5").update(body).digest("hex")}"`;
            // Re-read after consuming the upload because another request may have changed this key.
            const current =
                buckets.get(bucket) ?? new Map<string, StoredObject>();
            const previous = current.get(key);
            const updatedBytes =
                bytes - (previous?.body.length ?? 0) + body.length;
            if (
                updatedBytes > storageLimit ||
                (!previous && count >= objectLimit)
            ) {
                storageError(
                    response,
                    507,
                    "InsufficientStorage",
                    "Storage exceeds 64 MiB or 10000 objects",
                );
                return;
            }
            bytes = updatedBytes;
            if (!previous) count++;
            const modified = new Date().toISOString();
            current.set(key, { body, etag, contentType, metadata, modified });
            buckets.set(bucket, current);
            if (copySource !== undefined) {
                response.writeHead(200, { "content-type": "application/xml" });
                response.end(
                    `<?xml version="1.0" encoding="UTF-8"?><CopyObjectResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><ETag>${xml(etag)}</ETag><LastModified>${modified}</LastModified></CopyObjectResult>`,
                );
            } else response.writeHead(200, { etag }).end();
            return;
        }
        if (request.method === "DELETE") {
            if (object) {
                bytes -= object.body.length;
                count--;
                objects!.delete(key);
                if (!objects!.size) buckets.delete(bucket);
            }
            response.writeHead(204).end();
            return;
        }
        if (!object) {
            storageError(response, 404, "NoSuchKey", "Object not found");
            return;
        }
        const headers = {
            ...object.metadata,
            "content-type": object.contentType,
            "content-length": object.body.length,
            "accept-ranges": "bytes",
            "last-modified": new Date(object.modified).toUTCString(),
            etag: object.etag,
        };
        if (request.method === "GET" && request.headers.range !== undefined) {
            const range = byteRange(request.headers.range, object.body.length);
            if (!range) {
                response.setHeader(
                    "content-range",
                    `bytes */${object.body.length}`,
                );
                storageError(
                    response,
                    416,
                    "InvalidRange",
                    "Expected one satisfiable byte range",
                );
                return;
            }
            const [start, end] = range;
            response
                .writeHead(206, {
                    ...headers,
                    "content-length": end - start + 1,
                    "content-range": `bytes ${start}-${end}/${object.body.length}`,
                })
                .end(object.body.subarray(start, end + 1));
            return;
        }
        response
            .writeHead(200, headers)
            .end(request.method === "HEAD" ? undefined : object.body);
    });
    return {
        ...server,
        reset: () =>
            Effect.sync(() => {
                buckets.clear();
                bytes = 0;
                count = 0;
            }),
    };
});

function byteRange(header: string, length: number): [number, number] | undefined {
    const match = /^bytes=(\d*)-(\d*)$/.exec(header);
    if (
        !match ||
        !length ||
        (!(match[1] != null && match[1] !== "") &&
            !(match[2] != null && match[2] !== ""))
    )
        return undefined;
    if (!(match[1] != null && match[1] !== "")) {
        const suffix = Number(match[2]);
        return Number.isSafeInteger(suffix) && suffix > 0
            ? [Math.max(0, length - suffix), length - 1]
            : undefined;
    }
    const start = Number(match[1]);
    const end =
        match[2] != null && match[2] !== "" ? Number(match[2]) : length - 1;
    if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start >= length ||
        end < start
    )
        return undefined;
    return [start, Math.min(end, length - 1)];
}

function listObjects(
    response: ServerResponse,
    url: URL,
    bucket: string,
    objects: Map<string, StoredObject>,
) {
    const prefix = url.searchParams.get("prefix") ?? "";
    const delimiter = url.searchParams.get("delimiter") ?? "";
    const maximum = url.searchParams.get("max-keys") ?? "1000";
    if (!/^\d+$/.test(maximum) || Number(maximum) > 1000) {
        throw new HttpFailure(
            400,
            "max-keys must be an integer from 0 through 1000",
        );
    }
    const maxKeys = Number(maximum);
    let after = url.searchParams.get("start-after") ?? "";
    const token = url.searchParams.get("continuation-token");
    if (token !== null) {
        let cursor: unknown;
        try {
            cursor = JSON.parse(Buffer.from(token, "base64url").toString());
        } catch {
            throw new HttpFailure(400, "Invalid continuation token");
        }
        if (
            cursor == null ||
            typeof cursor !== "object" ||
            !("bucket" in cursor) ||
            cursor.bucket !== bucket ||
            !("prefix" in cursor) ||
            cursor.prefix !== prefix ||
            !("delimiter" in cursor) ||
            cursor.delimiter !== delimiter ||
            !("after" in cursor) ||
            typeof cursor.after !== "string"
        ) {
            throw new HttpFailure(
                400,
                "Continuation token does not match this listing",
            );
        }
        after = cursor.after;
    }
    const entries = new Map<string, StoredObject | null>();
    for (const [key, object] of objects) {
        if (!key.startsWith(prefix)) continue;
        const index = delimiter ? key.indexOf(delimiter, prefix.length) : -1;
        if (index !== -1)
            entries.set(key.slice(0, index + delimiter.length), null);
        else entries.set(key, object);
    }
    const compareKeys = (left: string, right: string) =>
        Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
    const keys = [...entries.keys()]
        .filter((key) => compareKeys(key, after) > 0)
        .sort(compareKeys);
    const page = keys.slice(0, maxKeys);
    const truncated = maxKeys > 0 && keys.length > page.length;
    const next = truncated
        ? Buffer.from(
              JSON.stringify({ bucket, prefix, delimiter, after: page.at(-1)! }),
          ).toString("base64url")
        : undefined;
    const contents = page
        .map((key) => {
            const object = entries.get(key);
            return object
                ? `<Contents><Key>${xml(key)}</Key><LastModified>${object.modified}</LastModified><ETag>${xml(object.etag)}</ETag><Size>${object.body.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`
                : `<CommonPrefixes><Prefix>${xml(key)}</Prefix></CommonPrefixes>`;
        })
        .join("");
    response.writeHead(200, { "content-type": "application/xml" });
    response.end(
        `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${xml(bucket)}</Name><Prefix>${xml(prefix)}</Prefix><Delimiter>${xml(delimiter)}</Delimiter><MaxKeys>${maxKeys}</MaxKeys><KeyCount>${page.length}</KeyCount><IsTruncated>${truncated}</IsTruncated>${token === null ? "" : `<ContinuationToken>${xml(token)}</ContinuationToken>`}${next != null && next !== "" ? `<NextContinuationToken>${next}</NextContinuationToken>` : ""}${contents}</ListBucketResult>`,
    );
}

type PreparedResponse = {
    method: string;
    path: string;
    status: number;
    headers: Record<string, string>;
    body: Buffer;
    times: number;
    hold: string | undefined;
    disconnect: boolean;
};

function validateHoldName(value: unknown): asserts value is string {
    if (typeof value !== "string" || !value.trim() || value.length > 256)
        throw new HttpFailure(
            400,
            "Hold name must be a nonempty string of at most 256 characters",
        );
}

function prepare(value: unknown, rawBody?: Uint8Array): PreparedResponse {
    if (
        value == null ||
        typeof value !== "object" ||
        !("method" in value) ||
        !("path" in value)
    ) {
        throw new HttpFailure(400, "Each script needs method and path");
    }
    const script: Record<string, unknown> = { ...value };
    if (script.hold !== undefined) validateHoldName(script.hold);
    if (script.disconnect !== undefined && typeof script.disconnect !== "boolean")
        throw new HttpFailure(400, "Script disconnect must be a boolean");
    if (script.hold !== undefined && script.disconnect === true)
        throw new HttpFailure(400, "A script cannot both hold and disconnect");
    if (
        typeof script.method !== "string" ||
        !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(script.method) ||
        ["CONNECT", "TRACE"].includes(script.method.toUpperCase())
    ) {
        throw new HttpFailure(400, "Invalid script method");
    }
    if (
        typeof script.path !== "string" ||
        !script.path.startsWith("/") ||
        script.path.startsWith("//") ||
        script.path.length > 8192 ||
        script.path.includes("?") ||
        script.path.includes("#") ||
        new URL(script.path, "http://127.0.0.1").pathname !== script.path ||
        script.path === "/health" ||
        script.path === "/__stub" ||
        script.path.startsWith("/__stub/")
    ) {
        throw new HttpFailure(
            400,
            "Script path must be an exact, unreserved pathname",
        );
    }
    const status = script.status === undefined ? 200 : script.status;
    if (
        typeof status !== "number" ||
        !Number.isInteger(status) ||
        status < 200 ||
        status > 599
    )
        throw new HttpFailure(400, "Script status must be from 200 through 599");
    const times = script.times === undefined ? 1 : script.times;
    if (
        typeof times !== "number" ||
        !Number.isInteger(times) ||
        times < 1 ||
        times > 1_000_000
    )
        throw new HttpFailure(400, "Script times must be from 1 through 1000000");
    const headers: Record<string, string> = {
        "content-type":
            script.binary === undefined && rawBody === undefined
                ? "application/json"
                : "application/octet-stream",
    };
    if (script.headers !== undefined) {
        if (
            script.headers === null ||
            typeof script.headers !== "object" ||
            Array.isArray(script.headers)
        )
            throw new HttpFailure(400, "Script headers must be an object");
        for (const [name, value] of Object.entries(script.headers)) {
            validateHeaderName(name);
            if (typeof value !== "string")
                throw new HttpFailure(
                    400,
                    "Script header values must be strings",
                );
            validateHeaderValue(name, value);
            if (
                [
                    "content-length",
                    "transfer-encoding",
                    "connection",
                    "keep-alive",
                    "trailer",
                    "upgrade",
                ].includes(name.toLowerCase())
            ) {
                throw new HttpFailure(
                    400,
                    "Script headers cannot control HTTP framing or connections",
                );
            }
            headers[name.toLowerCase()] = value;
        }
    }
    let body: Buffer;
    if (rawBody !== undefined) body = Buffer.from(rawBody);
    else if (script.binary !== undefined) {
        if (typeof script.binary !== "string")
            throw new HttpFailure(400, "Script binary must be canonical base64");
        body = Buffer.from(script.binary, "base64");
        if (body.toString("base64") !== script.binary)
            throw new HttpFailure(400, "Script binary must be canonical base64");
    } else
        body = Buffer.from(
            script.body === undefined ? "" : JSON.stringify(script.body),
        );
    if ([204, 205, 304].includes(status) && body.length)
        throw new HttpFailure(400, "This status cannot have a response body");
    return {
        method: script.method.toUpperCase(),
        path: script.path,
        status,
        headers,
        body,
        times,
        hold: script.hold,
        disconnect: script.disconnect ?? false,
    };
}

/**
 * Scripted loopback HTTP server. Queue calls append responses; each matching route consumes FIFO.
 * /health and /__stub control routes are reserved and excluded from request recording.
 * Unmatched requests use respond when supplied, otherwise return 501. JSON is the response encoding.
 * Incoming bodies are limited to 8 MiB. Queue: 1,000 scripts or 32 MiB including metadata.
 * Log: newest 1,000 requests or 32 MiB including metadata; oldest records are discarded.
 * Recorded bodies preserve exact bytes. close destroys all active sockets.
 */
export const startHttpStub = Effect.fnUntraced(function* <E = never>({
    port,
    tls,
    holdTimeoutMs = 60_000,
    respond,
}: {
    port?: number;
    tls?: StubTls;
    respond?: (
        request: StubRequest,
    ) => Effect.Effect<StubReply, E, NodeServices.NodeServices>;
    /** Positive integer milliseconds, at most ten minutes. Default: one minute. */
    holdTimeoutMs?: number;
} = {}) {
    if (
        !Number.isInteger(holdTimeoutMs) ||
        holdTimeoutMs < 1 ||
        holdTimeoutMs > 600_000
    )
        return yield* new StubConfigurationError({
            message:
                "Hold timeout must be an integer from 1 through 600000 milliseconds",
        });
    const scripts: PreparedResponse[] = [];
    const requests: StubRequest[] = [];
    const sizes: number[] = [];
    let scriptBytes = 0;
    let requestBytes = 0;
    const held = new Set<{
        name: string;
        size: number;
        finish(send: boolean): void;
    }>();
    const heldSockets = new Map<Socket, { count: number; timeout: number }>();
    let heldBytes = 0;
    const scriptSize = (script: PreparedResponse) =>
        script.body.length +
        Buffer.byteLength(
            JSON.stringify({ ...script, body: undefined, times: undefined }),
        );
    const trimLog = () => {
        while (requests.length > logLimit || requestBytes > stateLimit) {
            requests.shift();
            requestBytes -= sizes.shift()!;
        }
    };
    const requestSize = (request: StubRequest) =>
        request.body.byteLength +
        Buffer.byteLength(JSON.stringify({ ...request, body: undefined }));
    const control = {
        queue(input: StubResponse[]) {
            if (!Array.isArray(input))
                throw new HttpFailure(400, "Expected StubResponse[]");
            const additions = input.map((script) => prepare(script));
            const addedBytes = additions.reduce(
                (sum, script) => sum + scriptSize(script),
                0,
            );
            if (
                scripts.length + additions.length > queueLimit ||
                scriptBytes + addedBytes > stateLimit
            )
                throw new HttpFailure(
                    413,
                    "Script queue exceeds 1000 scripts or 32 MiB",
                );
            scripts.push(...additions);
            scriptBytes += addedBytes;
        },
        requests() {
            return requests.map(snapshotRequest);
        },
        reset() {
            for (const pending of held) pending.finish(false);
            scripts.length = 0;
            requests.length = 0;
            sizes.length = 0;
            scriptBytes = 0;
            requestBytes = 0;
        },
        release(name: string) {
            validateHoldName(name);
            let released = 0;
            for (const pending of held) {
                if (pending.name !== name) continue;
                pending.finish(true);
                released++;
            }
            return released;
        },
    };
    const run = Effect.runPromiseWith(
        yield* Effect.context<NodeServices.NodeServices>(),
    );
    const server = yield* listen(
        port,
        async (request, response, url) => {
            const method = request.method ?? "GET";
            if (method === "GET" && url.pathname === "/health") {
                response.writeHead(200).end("ok");
                return;
            }
            const body = await readBody(request);
            if (
                url.pathname === "/__stub" ||
                url.pathname.startsWith("/__stub/")
            ) {
                if (method === "GET" && url.pathname === "/__stub/requests") {
                    json(response, 200, {
                        requests: requests.map((request) => ({
                            ...request,
                            body: Buffer.from(request.body).toString("base64"),
                        })),
                    });
                    return;
                }
                if (method === "POST" && url.pathname === "/__stub/reset") {
                    control.reset();
                    json(response, 200, { reset: true });
                    return;
                }
                if (
                    method === "POST" &&
                    ["/__stub/queue", "/__stub/release"].includes(url.pathname)
                ) {
                    let input: unknown;
                    try {
                        input = JSON.parse(body.toString());
                    } catch {
                        throw new HttpFailure(
                            400,
                            "Control body must be valid JSON",
                        );
                    }
                    if (url.pathname === "/__stub/release") {
                        const name =
                            input != null &&
                            typeof input === "object" &&
                            "name" in input
                                ? input.name
                                : undefined;
                        validateHoldName(name);
                        json(response, 200, {
                            released: control.release(name),
                        });
                        return;
                    }
                    if (
                        input == null ||
                        typeof input !== "object" ||
                        !("scripts" in input) ||
                        !Array.isArray(input.scripts)
                    )
                        throw new HttpFailure(
                            400,
                            "Expected { scripts: StubResponse[] }",
                        );
                    control.queue(input.scripts);
                    json(response, 200, { queued: input.scripts.length });
                    return;
                }
                json(response, 404, { error: "Unknown control route" });
                return;
            }
            const headers = Object.fromEntries(
                Object.entries(request.headers).map(([name, value]) => [
                    name,
                    Array.isArray(value) ? value.join(", ") : (value ?? ""),
                ]),
            );
            const recorded: StubRequest = {
                method,
                path: request.url ?? "/",
                headers,
                body: new Uint8Array(body),
            };
            const size = requestSize(recorded);
            requests.push(recorded);
            sizes.push(size);
            requestBytes += size;
            trimLog();
            const index = scripts.findIndex(
                (script) =>
                    script.method === method && script.path === url.pathname,
            );
            const script = scripts[index];
            if (!script) {
                if (respond) {
                    if (response.destroyed) return;
                    try {
                        const controller = new AbortController();
                        const cancel = () => controller.abort();
                        response.once("close", cancel);
                        let reply: StubReply;
                        try {
                            reply = await run(
                                Effect.suspend(() =>
                                    respond(snapshotRequest(recorded)),
                                ),
                                { signal: controller.signal },
                            );
                        } finally {
                            response.off("close", cancel);
                        }
                        if (
                            reply == null ||
                            typeof reply !== "object" ||
                            Array.isArray(reply) ||
                            (reply.disconnect !== undefined &&
                                typeof reply.disconnect !== "boolean")
                        )
                            throw new StubReplyError({
                                message: "Invalid responder reply",
                            });
                        if (reply.disconnect === true) {
                            response.destroy();
                            return;
                        }
                        if (reply.status === undefined)
                            throw new StubReplyError({
                                message: "Responder reply requires status",
                            });
                        const prepared = prepare(
                            {
                                method: "GET",
                                path: "/",
                                status: reply.status,
                                headers: reply.headers,
                                body: reply.body,
                            },
                            reply.body instanceof Uint8Array
                                ? reply.body
                                : undefined,
                        );
                        response
                            .writeHead(prepared.status, {
                                ...prepared.headers,
                                "content-length": prepared.body.length,
                            })
                            .end(prepared.body);
                    } catch (error) {
                        recorded.error = (
                            error instanceof Error ? error.message : String(error)
                        ).slice(0, 4096);
                        const position = requests.indexOf(recorded);
                        if (position !== -1) {
                            const updatedSize = requestSize(recorded);
                            requestBytes += updatedSize - sizes[position]!;
                            sizes[position] = updatedSize;
                            trimLog();
                        }
                        throw new HttpFailure(500, recorded.error);
                    }
                    return;
                }
                json(response, 501, {
                    error: `Unscripted ${method} ${url.pathname}`,
                });
                return;
            }
            if (--script.times === 0) {
                scripts.splice(index, 1);
                scriptBytes -= scriptSize(script);
            }
            const send = () =>
                response
                    .writeHead(script.status, {
                        ...script.headers,
                        "content-length": script.body.length,
                    })
                    .end(script.body);
            if (script.disconnect) {
                response.destroy();
                return;
            }
            if (script.hold !== undefined) {
                if (response.destroyed) return;
                const size = scriptSize(script);
                if (held.size >= queueLimit || heldBytes + size > stateLimit)
                    throw new HttpFailure(
                        413,
                        "Held responses exceed 1000 responses or 32 MiB",
                    );
                await new Promise<void>((resolve) => {
                    const socket = request.socket;
                    const socketState = heldSockets.get(socket) ?? {
                        count: 0,
                        timeout: socket.timeout ?? 0,
                    };
                    heldSockets.set(socket, socketState);
                    socketState.count++;
                    socket.setTimeout(0);
                    const pending = {
                        name: script.hold!,
                        size,
                        finish(shouldSend: boolean) {
                            if (!held.delete(pending)) return;
                            heldBytes -= size;
                            clearTimeout(timer);
                            response.off("close", disconnected);
                            if (--socketState.count === 0) {
                                heldSockets.delete(socket);
                                if (!socket.destroyed)
                                    socket.setTimeout(socketState.timeout);
                            }
                            if (shouldSend && !response.destroyed) {
                                send();
                            } else response.destroy();
                            resolve();
                        },
                    };
                    const disconnected = () => pending.finish(false);
                    const timer = setTimeout(disconnected, holdTimeoutMs);
                    held.add(pending);
                    heldBytes += size;
                    response.once("close", disconnected);
                });
                return;
            }
            send();
        },
        tls,
    );
    return {
        ...server,
        queue: (input: StubResponse[]) =>
            Effect.try({
                try: () => control.queue(input),
                catch: stubControlError,
            }),
        requests: () => Effect.sync(() => control.requests()),
        reset: () => Effect.sync(() => control.reset()),
        release: (name: string) =>
            Effect.try({
                try: () => control.release(name),
                catch: stubControlError,
            }),
    };
});

/** Control calls have a 10-second timeout and reject unsuccessful HTTP responses. */
export function createStubControl(url: string): StubControl {
    const origin = new URL(url);
    if (
        !["http:", "https:"].includes(origin.protocol) ||
        origin.username ||
        origin.password ||
        origin.pathname !== "/" ||
        origin.search ||
        origin.hash
    )
        throw new TypeError("Stub URL must be an HTTP origin");
    const call = (path: string, body?: unknown) =>
        Effect.tryPromise({
            try: async (signal): Promise<unknown> => {
                const response = await fetch(new URL(`/__stub/${path}`, origin), {
                    method: body === undefined ? "GET" : "POST",
                    headers: { "content-type": "application/json" },
                    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
                    signal: AbortSignal.any([
                        signal,
                        AbortSignal.timeout(10_000),
                    ]),
                });
                const value: unknown = await response.json();
                if (!response.ok)
                    throw new StubControlError({
                        message: `HTTP stub ${response.status}: ${JSON.stringify(value)}`,
                    });
                return value;
            },
            catch: stubControlError,
        });
    return {
        queue: (scripts) => call("queue", { scripts }).pipe(Effect.asVoid),
        requests: () =>
            call("requests").pipe(
                Effect.flatMap((value) => {
                    if (
                        !isRecord(value) ||
                        !Array.isArray(value.requests) ||
                        !value.requests.every(isWireRequest)
                    )
                        return Effect.fail(
                            new StubControlError({
                                message: "Invalid HTTP stub requests response",
                            }),
                        );
                    return Effect.succeed(
                        value.requests.map((request) => ({
                            ...request,
                            body: new Uint8Array(
                                Buffer.from(request.body, "base64"),
                            ),
                        })),
                    );
                }),
            ),
        reset: () => call("reset", {}).pipe(Effect.asVoid),
        release: (name) =>
            Effect.try({
                try: () => validateHoldName(name),
                catch: stubControlError,
            }).pipe(
                Effect.andThen(call("release", { name })),
                Effect.flatMap((value) =>
                    isRecord(value) && typeof value.released === "number"
                        ? Effect.succeed(value.released)
                        : Effect.fail(
                              new StubControlError({
                                  message: "Invalid HTTP stub release response",
                              }),
                          ),
                ),
            ),
    };
}

function isWireRequest(
    value: unknown,
): value is Omit<StubRequest, "body"> & { body: string } {
    return (
        isRecord(value) &&
        typeof value.method === "string" &&
        typeof value.path === "string" &&
        typeof value.body === "string" &&
        isStringRecord(value.headers) &&
        (value.error === undefined || typeof value.error === "string")
    );
}
