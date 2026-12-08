import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import type { Transport } from "@sveltejs/kit";
import { Data, Effect, Schema } from "effect";

import { isCallableModule, isRecord } from "./payload.ts";

export type RemoteKind =
    | "query"
    | "command"
    | "form"
    | "query.batch"
    | "prerender";
const FormIssues = Schema.Array(
    Schema.Struct({
        message: Schema.String,
        name: Schema.String,
        path: Schema.Array(Schema.Union([Schema.String, Schema.Number])),
        server: Schema.optionalKey(Schema.Boolean),
    }),
);
type FormIssues = typeof FormIssues.Type;
const isFormIssues = Schema.is(FormIssues);

export type RemoteOutcome<Output> = { status: number } & (
    | { type: "result"; result: Output; issues?: FormIssues }
    | { type: "invalid"; issues: FormIssues }
    | { type: "error"; error: unknown; errorStatus: number }
    | { type: "redirect"; location: string }
);

export type WireReply = {
    status: number;
    statusText?: string;
    location?: string;
    body: string;
};

export class RemoteProtocolError extends Data.TaggedError("RemoteProtocolError")<{
    readonly message: string;
    readonly cause?: unknown;
}> {}

export class RemotePayloadError extends Data.TaggedError("RemotePayloadError")<{
    readonly direction: "input" | "output";
    readonly message: string;
    readonly cause: Schema.SchemaError;
}> {}

export function payloadError(direction: "input" | "output") {
    return (cause: Schema.SchemaError) =>
        new RemotePayloadError({
            direction,
            message: `Remote ${direction} does not match its schema`,
            cause,
        });
}

// Only this module knows Kit's private wire format. Verify the installed
// version and callable exports, and treat every dynamically loaded return as unknown.
const require = createRequire(import.meta.url);
const kit = dirname(require.resolve("@sveltejs/kit/package.json"));
const metadata: unknown = require(join(kit, "package.json"));
if (!isRecord(metadata) || typeof metadata.version !== "string")
    throw new Error("Invalid SvelteKit package version");
const version = metadata.version;
if (version !== "2.70.3")
    throw new Error(
        `Remote protocol requires @sveltejs/kit 2.70.3, received ${version}`,
    );

async function callableModule<const K extends string>(
    file: string,
    names: readonly K[],
) {
    const loaded: unknown = await import(pathToFileURL(file).href);
    if (!isCallableModule(loaded, names))
        throw new Error(
            "Invalid remote protocol module exports: " + names.join(", "),
        );
    return loaded;
}

const shared = await callableModule(join(kit, "src/runtime/shared.js"), [
    "stringify_remote_arg",
    "stringify_command_arg",
    "parse_remote_arg",
    "stringify",
]);
const forms = await callableModule(join(kit, "src/runtime/form-utils.js"), [
    "serialize_binary_form",
    "deserialize_binary_form",
]);
const hashing = await callableModule(join(kit, "src/utils/hash.js"), ["hash"]);
const devalue = await callableModule(
    createRequire(join(kit, "package.json")).resolve("devalue"),
    ["parse"],
);

function text(value: unknown): string {
    if (typeof value !== "string")
        failProtocol("Expected a string from the Kit codec");
    return value;
}

export function remoteId(module: string, name: string): string {
    return `${text(hashing.hash(module))}/${name}`;
}

export function remoteEndpoint(
    baseURL: string,
    id: string,
    endpoint = "/_app/remote/",
) {
    return new URL(endpoint + id, baseURL);
}

function stringify(value: unknown, transport: Transport): string {
    return text(shared.stringify(value, transport));
}

function decode(value: string, transport: Transport): unknown {
    return devalue.parse(
        value,
        Object.fromEntries(
            Object.entries(transport).map(([key, codec]) => [key, codec.decode]),
        ),
    );
}

const binaryForm = "application/x-sveltekit-formdata";

// The intercepted request port only reads data. Forwarding still uses the original
// Playwright Request to retain headers, body and method.
type IncomingRequest = {
    url(): string;
    postDataJSON(): unknown;
    postDataBuffer(): Buffer | null;
    headers(): Record<string, string>;
};

export function readRemoteRequest(
    request: IncomingRequest,
    endpoint: URL,
    id: string,
    kind: RemoteKind,
    transport: Transport,
) {
    return Effect.tryPromise({
        try: async (signal) => {
            const url = new URL(request.url());
            const queryKey = `${id}/${url.searchParams.get("payload") ?? ""}`;
            if (kind === "form") {
                const form: unknown = await forms.deserialize_binary_form(
                    new Request(url, {
                        method: "POST",
                        headers: request.headers(),
                        body: new Uint8Array(request.postDataBuffer() ?? []),
                        signal,
                    }),
                );
                if (!isRecord(form) || !("data" in form))
                    failProtocol("Invalid remote form request");
                return { inputs: [form.data], queryKey };
            }
            if (kind === "query.batch") {
                const body = request.postDataJSON();
                if (
                    !isRecord(body) ||
                    !Array.isArray(body.payloads) ||
                    !body.payloads.every(
                        (part: unknown) => typeof part === "string",
                    )
                )
                    failProtocol("Invalid remote batch request payloads");
                if (body.payloads.length === 0)
                    failProtocol("Empty remote batch request");
                return {
                    inputs: body.payloads.map((part) =>
                        shared.parse_remote_arg(part, transport),
                    ),
                    queryKey,
                };
            }
            let payload = url.searchParams.get("payload") ?? "";
            if (kind === "command") {
                const command = request.postDataJSON();
                if (!isRecord(command) || typeof command.payload !== "string")
                    failProtocol("Invalid remote command request payload");
                payload = command.payload;
            } else if (kind === "prerender") {
                payload = url.pathname.slice(endpoint.pathname.length + 1);
            }
            return {
                inputs: [shared.parse_remote_arg(payload, transport)],
                queryKey,
            };
        },
        catch: protocolFailure("Could not decode the Kit remote request"),
    });
}

export function writeRemoteRequest(
    url: URL,
    kind: RemoteKind,
    input: unknown,
    transport: Transport,
) {
    return Effect.tryPromise({
        try: async () => {
            const headers: Record<string, string> = {
                origin: url.origin,
                "x-sveltekit-pathname": "/",
                "x-sveltekit-search": "",
            };
            let data: string | Buffer | undefined;
            if (kind === "form") {
                headers["content-type"] = binaryForm;
                const form = forms.serialize_binary_form(input, {});
                if (!isRecord(form) || !(form.blob instanceof Blob))
                    failProtocol("Invalid remote form encoding");
                data = Buffer.from(await form.blob.arrayBuffer());
            } else if (kind === "command" || kind === "query.batch") {
                headers["content-type"] = "application/json";
                data =
                    kind === "command"
                        ? JSON.stringify({
                              payload: text(
                                  await shared.stringify_command_arg(
                                      input,
                                      transport,
                                  ),
                              ),
                          })
                        : JSON.stringify({
                              payloads: [
                                  text(
                                      shared.stringify_remote_arg(
                                          input,
                                          transport,
                                      ),
                                  ),
                              ],
                          });
            } else {
                const payload = text(
                    shared.stringify_remote_arg(input, transport),
                );
                if (kind === "prerender")
                    url.pathname += payload ? `/${payload}` : "";
                else url.searchParams.set("payload", payload);
            }
            return {
                headers,
                ...(data === undefined
                    ? { method: "GET" }
                    : { method: "POST", data }),
            };
        },
        catch: protocolFailure("Could not encode the Kit remote request"),
    });
}

function failProtocol(message: string): never {
    throw new RemoteProtocolError({ message });
}

function protocolFailure(message: string) {
    return (cause: unknown) =>
        cause instanceof RemoteProtocolError
            ? cause
            : new RemoteProtocolError({ message, cause });
}

// Kit's query client reads q[key].v, while direct calls and other clients read _.
type WireOutcome =
    | RemoteOutcome<never>
    | {
          type: "value";
          status: number;
          value: unknown;
          issues?: FormIssues;
          replace: (value: unknown) => void;
      };

function readReply(
    reply: WireReply,
    kind: RemoteKind,
    count: number,
    transport: Transport,
    queryKey?: string,
): { results: WireOutcome[]; serialize?: () => string } {
    const results: WireOutcome[] = [];
    const { status, body } = reply;
    const repeat = (outcome: RemoteOutcome<never>) => ({
        results: Array.from({ length: count }, () => outcome),
    });
    if (status >= 300 && status < 400 && reply.location !== undefined)
        return repeat({ type: "redirect", status, location: reply.location });

    const ok = status >= 200 && status < 300;
    let envelope: unknown;
    try {
        envelope = JSON.parse(body);
    } catch {
        if (ok) failProtocol("Invalid remote response JSON");
    }
    if (!ok || (isRecord(envelope) && envelope.type === "error")) {
        if (
            ok &&
            (!isRecord(envelope) ||
                !("error" in envelope) ||
                (envelope.status !== undefined &&
                    typeof envelope.status !== "number"))
        )
            failProtocol("Invalid remote response envelope");
        if (!ok && reply.statusText === undefined) {
            // Preserve invokeRemote's raw error body for non-Kit HTTP failures.
            return repeat({
                type: "error",
                status,
                errorStatus: status,
                error: isRecord(envelope) ? (envelope.error ?? body) : body,
            });
        }
        const errorStatus =
            isRecord(envelope) && typeof envelope.status === "number"
                ? envelope.status
                : ok
                  ? 500
                  : status;
        const error = isRecord(envelope) ? envelope.error : reply.statusText;
        return repeat({
            type: "error",
            status,
            errorStatus,
            error:
                reply.statusText === undefined
                    ? error
                    : httpErrorBody(error, errorStatus),
        });
    }
    if (
        !isRecord(envelope) ||
        envelope.type !== "result" ||
        typeof envelope.data !== "string"
    )
        failProtocol("Invalid remote response envelope");
    const data = decode(envelope.data, transport);
    if (!isRecord(data)) failProtocol("Invalid remote decoded envelope");
    if (typeof data.redirect === "string")
        return repeat({ type: "redirect", status, location: data.redirect });
    if (!("_" in data) || data.redirect !== undefined)
        failProtocol("Invalid remote decoded envelope");

    const result = (
        record: Record<string, unknown>,
        key: string,
        issues?: FormIssues,
        alsoReplace?: (value: unknown) => void,
    ): WireOutcome => ({
        type: "value",
        status,
        value: record[key],
        ...(issues === undefined ? {} : { issues }),
        replace(value) {
            record[key] = value;
            alsoReplace?.(value);
        },
    });
    if (kind === "query.batch") {
        if (!Array.isArray(data._) || data._.length !== count)
            failProtocol("Invalid remote batch response");
        for (const entry of data._) {
            if (!isRecord(entry)) failProtocol("Invalid remote batch response");
            if (entry.type === "result" && "data" in entry)
                results.push(result(entry, "data"));
            else if (
                entry.type === "error" &&
                typeof entry.status === "number" &&
                "error" in entry
            )
                results.push({
                    type: "error",
                    status,
                    errorStatus: entry.status,
                    error: entry.error,
                });
            else failProtocol("Invalid remote batch response");
        }
    } else if (kind === "form") {
        if (!isRecord(data._)) failProtocol("Invalid remote form response");
        const issues = data._.issues;
        if (issues !== undefined && !isFormIssues(issues))
            failProtocol("Invalid remote form response issues");
        if ("result" in data._) results.push(result(data._, "result", issues));
        else if (issues !== undefined)
            results.push({ type: "invalid", status, issues });
        else failProtocol("Invalid remote form response");
    } else if (kind === "query" && queryKey !== undefined) {
        const node = isRecord(data.q) ? data.q[queryKey] : undefined;
        if (!isRecord(node) || !("v" in node) || node.e !== undefined)
            failProtocol("Invalid remote query result node");
        results.push(
            result(node, "v", undefined, (value) => {
                data._ = value;
            }),
        );
    } else {
        results.push(result(data, "_"));
    }
    return {
        results,
        serialize: () =>
            JSON.stringify({ ...envelope, data: stringify(data, transport) }),
    };
}

export function decodeRemoteReply<Output, E = never, R = never>(
    reply: WireReply,
    kind: RemoteKind,
    count: number,
    transport: Transport,
    output: Schema.Codec<Output, unknown>,
    queryKey?: string,
    edit?: (result: Output, index: number) => Effect.Effect<Output, E, R>,
) {
    return Effect.gen(function* () {
        const { results, serialize } = yield* Effect.try({
            try: () => readReply(reply, kind, count, transport, queryKey),
            catch: protocolFailure("Could not decode the Kit remote reply"),
        });
        let changed = false;
        const outcomes = yield* Effect.forEach(
            results,
            (
                entry,
                index,
            ): Effect.Effect<RemoteOutcome<Output>, RemotePayloadError | E, R> =>
                Effect.gen(function* () {
                    if (entry.type !== "value") return entry;
                    let result = yield* Schema.decodeUnknownEffect(output)(
                        entry.value,
                    ).pipe(Effect.mapError(payloadError("output")));
                    if (edit !== undefined && entry.issues === undefined) {
                        result = yield* edit(result, index);
                        const encoded = yield* Schema.encodeEffect(output)(
                            result,
                        ).pipe(Effect.mapError(payloadError("output")));
                        result = yield* Schema.decodeUnknownEffect(output)(
                            encoded,
                        ).pipe(Effect.mapError(payloadError("output")));
                        entry.replace(encoded);
                        changed = true;
                    }
                    return {
                        type: "result",
                        status: entry.status,
                        result,
                        ...(entry.issues === undefined
                            ? {}
                            : { issues: entry.issues }),
                    };
                }),
        );
        const body =
            changed && serialize !== undefined
                ? yield* Effect.try({
                      try: serialize,
                      catch: protocolFailure(
                          "Could not encode the Kit remote reply",
                      ),
                  })
                : reply.body;
        return { outcomes, body };
    });
}

// Kit 2.70.3: exports/internal/index.js normalizes the HttpError body.
function httpErrorBody(error: unknown, status: number): unknown {
    if (typeof error === "string") return { message: error };
    return error === undefined || error === null || error === false || error === 0
        ? { message: `Error: ${status}` }
        : error;
}

export function remoteError(
    status: number,
    errorStatus: number,
    error: object,
): WireReply {
    return {
        status,
        statusText: "",
        body: JSON.stringify({ type: "error", status: errorStatus, error }),
    };
}

function remoteResult(
    kind: RemoteKind,
    result: unknown,
    count: number,
    transport: Transport,
    queryKey: string,
): WireReply {
    const value =
        kind === "form"
            ? { submission: true, result }
            : kind === "query.batch"
              ? Array.from({ length: count }, () => ({
                    type: "result",
                    data: result,
                }))
              : result;
    const data = {
        _: value,
        ...(kind === "query" ? { q: { [queryKey]: { v: result } } } : {}),
    };
    return {
        status: 200,
        body: JSON.stringify({
            type: "result",
            data: stringify(data, transport),
        }),
    };
}

export function encodeRemoteResult(
    kind: RemoteKind,
    result: unknown,
    count: number,
    transport: Transport,
    queryKey: string,
) {
    return Effect.try({
        try: () => remoteResult(kind, result, count, transport, queryKey),
        catch: protocolFailure("Could not encode the Kit remote reply"),
    });
}
