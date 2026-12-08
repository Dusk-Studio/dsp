import type {
    APIRequestContext,
    APIResponse,
    BrowserContext,
    Page,
    Route,
} from "@playwright/test";
import type { Transport } from "@sveltejs/kit";
import { Effect, Option, Schema, Scope } from "effect";

import { playwright, type PlaywrightError } from "./playwright.ts";
import {
    decodeRemoteReply,
    encodeRemoteResult,
    payloadError,
    readRemoteRequest,
    remoteEndpoint,
    remoteError,
    remoteId,
    RemoteProtocolError,
    writeRemoteRequest,
    type RemoteKind,
    type RemoteOutcome,
    type WireReply,
} from "./remote-protocol.ts";
import { withFreshRequest } from "./request.ts";

export {
    RemotePayloadError,
    RemoteProtocolError,
    type RemoteKind,
    type RemoteOutcome,
} from "./remote-protocol.ts";

export type Remote<Input, Output> = {
    readonly id: string;
    readonly kind: RemoteKind;
    readonly input: Schema.Codec<Input, unknown>;
    readonly output: Schema.Codec<Output, unknown>;
};

/** module is the POSIX path relative to the SvelteKit app root, including .remote.ts. */
export function remote<Input, Output>(
    kind: RemoteKind,
    module: string,
    name: string,
    schemas: Pick<Remote<Input, Output>, "input" | "output">,
): Remote<Input, Output> {
    if (!module.endsWith(".remote.ts") && !module.endsWith(".remote.js"))
        throw new Error("Remote module must end in .remote.ts or .remote.js");
    if (
        module.startsWith("/") ||
        module.includes("\\") ||
        module.split("/").some((part) => part === ".." || part === ".") ||
        !/^[\w$]+$/u.test(name)
    )
        throw new Error("Use an app-relative POSIX module path and named export");
    return { kind, id: remoteId(module, name), ...schemas };
}

type ReplyFault =
    | { type: "http-after-response"; status: number }
    | { type: "lost-response" };

export type RemoteFault<Output, Input, E = never, R = never> = {
    delayMs?: number;
} & (
    | { type: "continue" }
    | { type: "abort" }
    | ReplyFault
    | {
          type: "transform";
          transform: (
              result: Output,
              call: RemoteCall<Input>,
          ) => Effect.Effect<Output, E, R>;
      }
    | {
          type: "hold";
          timeoutMs?: number;
          until: (
              call: RemoteCall<Input>,
          ) => Effect.Effect<ReplyFault | void, E, R>;
      }
    | { type: "http"; status: number }
    | { type: "result"; result: Output }
    | {
          type: "error";
          status: number;
          error: { message: string; [key: string]: unknown };
      }
);

export type RemoteCall<Input> = {
    readonly input: Input;
    readonly number: number;
};

type ObservedResponse<Output> = { serverRan: boolean | "unknown" } & (
    | RemoteOutcome<Output>
    | { type: "network-error"; status: null }
);
type ObservedCall<Input, Output> = RemoteCall<Input> & {
    readonly response?: ObservedResponse<Output>;
};
type Options = { baseURL: string; endpoint?: string; transport?: Transport };

/** The journey scope owns the route. Page/context close also cancels active route work. */
export function interceptRemote<Input, Output, E = never, R = never>(
    scope: Page | BrowserContext,
    target: Remote<Input, Output>,
    options: Options & {
        fault?:
            | RemoteFault<Output, Input, E, R>
            | ((
                  call: RemoteCall<Input>,
              ) => RemoteFault<Output, Input, E, R> | undefined);
    },
) {
    return Effect.gen(function* () {
        const transport = options.transport ?? {};
        const endpoint = yield* resolveEndpoint(target.id, options);
        const run = Effect.runPromiseWith(
            yield* Effect.context<Exclude<R, Scope.Scope>>(),
        );
        const match = (url: URL) =>
            url.origin === endpoint.origin &&
            (url.pathname === endpoint.pathname ||
                url.pathname.startsWith(`${endpoint.pathname}/`));
        const calls: (RemoteCall<Input> & {
            response?: ObservedResponse<Output>;
        })[] = [];
        const lifetime = new AbortController();
        let targetClosed = false;
        const close = () => {
            targetClosed = true;
            lifetime.abort();
        };
        const intercept = Effect.fnUntraced(function* (route: Route) {
            const request = route.request();
            const { inputs, queryKey } = yield* readRemoteRequest(
                request,
                endpoint,
                target.id,
                target.kind,
                transport,
            );
            const decoded = yield* Effect.forEach(inputs, (input) =>
                Schema.decodeUnknownEffect(target.input)(input).pipe(
                    Effect.mapError(payloadError("input")),
                ),
            );
            const observed = decoded.map((input) => {
                const call: (typeof calls)[number] = {
                    input,
                    number: calls.length + 1,
                };
                calls.push(call);
                return call;
            });
            const first = observed[0];
            if (first === undefined)
                return yield* new RemoteProtocolError({
                    message: "Empty remote batch request",
                });
            const key = target.kind === "query" ? queryKey : undefined;
            // A batch has one HTTP reply. Results and transforms are per input.
            const fault =
                typeof options.fault === "function"
                    ? options.fault(first)
                    : options.fault;
            const read = (reply: WireReply) =>
                decodeRemoteReply(
                    reply,
                    target.kind,
                    inputs.length,
                    transport,
                    target.output,
                    key,
                );
            const record = (
                outcomes: RemoteOutcome<Output>[],
                serverRan: boolean,
            ) => {
                for (const [index, call] of observed.entries()) {
                    const outcome = outcomes[index];
                    if (outcome !== undefined)
                        call.response = { ...outcome, serverRan };
                }
            };
            const send = (reply: WireReply, serverRan: boolean) =>
                Effect.gen(function* () {
                    record((yield* read(reply)).outcomes, serverRan);
                    yield* playwright(() =>
                        route.fulfill({
                            status: reply.status,
                            contentType: "application/json",
                            body: reply.body,
                        }),
                    );
                });
            const drop = (serverRan: boolean | "unknown") =>
                Effect.suspend(() => {
                    for (const call of observed)
                        call.response = {
                            type: "network-error",
                            status: null,
                            serverRan,
                        };
                    return playwright(() => route.abort("failed"));
                });

            if (fault?.delayMs !== undefined) yield* Effect.sleep(fault.delayMs);
            if (fault?.type === "abort") return yield* drop(false);
            if (fault?.type === "http")
                return yield* send(yield* httpError(fault.status), false);
            if (fault?.type === "error")
                return yield* send(
                    remoteError(200, fault.status, fault.error),
                    false,
                );
            if (fault?.type === "result") {
                const result = yield* Schema.encodeEffect(target.output)(
                    fault.result,
                ).pipe(Effect.mapError(payloadError("output")));
                return yield* send(
                    yield* encodeRemoteResult(
                        target.kind,
                        result,
                        inputs.length,
                        transport,
                        queryKey,
                    ),
                    false,
                );
            }

            // The isolated upstream context keeps Set-Cookie out of the actor's
            // jar until the browser receives the reply.
            yield* withFreshRequest({ baseURL: endpoint.origin }, (client) =>
                Effect.gen(function* () {
                    const headers = yield* playwright(() => request.allHeaders());
                    const upstream = yield* playwright(() =>
                        client.fetch(request, {
                            headers,
                            maxRedirects: 0,
                            maxRetries: 0,
                        }),
                    ).pipe(
                        Effect.flatMap((response) =>
                            readResponse(response).pipe(
                                Effect.map((reply) => ({ response, reply })),
                            ),
                        ),
                        Effect.option,
                    );
                    if (Option.isNone(upstream)) return yield* drop("unknown");
                    const { response, reply } = upstream.value;
                    const action =
                        fault?.type === "hold"
                            ? yield* holdReply(fault, first, target.id)
                            : fault;
                    if (action === "timeout")
                        return yield* send(
                            remoteError(504, 504, {
                                message: `Remote ${target.id} call ${first.number} release timed out`,
                            }),
                            true,
                        );
                    if (action?.type === "lost-response")
                        return yield* drop(true);
                    if (action?.type === "http-after-response")
                        return yield* send(yield* httpError(action.status), true);
                    const delivered =
                        action?.type === "transform"
                            ? yield* decodeRemoteReply(
                                  reply,
                                  target.kind,
                                  inputs.length,
                                  transport,
                                  target.output,
                                  key,
                                  (result, index) =>
                                      action.transform(result, observed[index]!),
                              )
                            : yield* read(reply);
                    record(delivered.outcomes, true);
                    if (delivered.body === reply.body) {
                        yield* playwright(() => route.fulfill({ response }));
                    } else {
                        const headers = response.headers();
                        delete headers["content-length"];
                        delete headers["content-encoding"];
                        delete headers["transfer-encoding"];
                        yield* playwright(() =>
                            route.fulfill({
                                response,
                                headers,
                                body: delivered.body,
                            }),
                        );
                    }
                }),
            );
        });
        const active = new Set<Promise<void>>();
        const handler = (route: Route) => {
            const handled = run(Effect.scoped(intercept(route)), {
                signal: lifetime.signal,
            }).catch(async (error: unknown) => {
                await route.abort("failed").catch(() => {});
                if (!lifetime.signal.aborted) throw error;
            });
            active.add(handled);
            return handled.finally(() => {
                active.delete(handled);
            });
        };
        const lifecycle: {
            on(event: "close", listener: () => void): void;
            off(event: "close", listener: () => void): void;
        } = scope;
        let disposed: Promise<void> | undefined;
        const dispose = playwright(
            () =>
                (disposed ??= (async () => {
                    lifetime.abort();
                    try {
                        // Playwright needs the registered handler to abort routes already in flight.
                        await Promise.allSettled(active);
                        if (!targetClosed) await scope.unroute(match, handler);
                    } catch (cause) {
                        if (!targetClosed) throw cause;
                    } finally {
                        lifecycle.off("close", close);
                        await Promise.allSettled(active);
                    }
                })()),
        );
        yield* Effect.acquireRelease(
            playwright(async () => {
                lifecycle.on("close", close);
                try {
                    await scope.route(match, handler);
                } catch (cause) {
                    lifetime.abort();
                    lifecycle.off("close", close);
                    throw cause;
                }
            }),
            () => dispose.pipe(Effect.orDie),
        );
        const observedCalls: readonly ObservedCall<Input, Output>[] = calls;
        return {
            calls: observedCalls,
            get count() {
                return calls.length;
            },
            dispose,
        };
    });
}

function resolveEndpoint(id: string, options: Options) {
    return Effect.try({
        try: () => remoteEndpoint(options.baseURL, id, options.endpoint),
        catch: (cause) =>
            new RemoteProtocolError({
                message: "Invalid Kit remote endpoint",
                cause,
            }),
    });
}

function httpError(status: number) {
    if (!Number.isInteger(status) || status < 400 || status > 599)
        return Effect.fail(
            new RemoteProtocolError({
                message: "Remote HTTP faults require a status from 400 to 599",
            }),
        );
    return Effect.succeed(
        remoteError(status, status, { message: `HTTP ${status}` }),
    );
}

function holdReply<Input, Output, E, R>(
    fault: Extract<RemoteFault<Output, Input, E, R>, { type: "hold" }>,
    call: RemoteCall<Input>,
    id: string,
) {
    const timeout = fault.timeoutMs ?? 5_000;
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647)
        return Effect.fail(
            new RemoteProtocolError({
                message: `Invalid remote hold timeout for ${id}`,
            }),
        );
    return Effect.scoped(Effect.suspend(() => fault.until(call))).pipe(
        Effect.timeoutOption(timeout),
        Effect.map((action) =>
            Option.getOrElse(action, () => "timeout" as const),
        ),
    );
}

function readResponse(
    response: APIResponse,
    includeStatusText = true,
): Effect.Effect<WireReply, PlaywrightError> {
    return playwright(async () => {
        const location = response.headers()["location"];
        return {
            status: response.status(),
            ...(includeStatusText ? { statusText: response.statusText() } : {}),
            ...(location === undefined ? {} : { location }),
            body: await response.text(),
        };
    });
}

/** Omit actor for a fresh credential-free request, or pass a journey actor's page. */
export function invokeRemote<Input, Output>(
    target: Remote<Input, Output>,
    input: NoInfer<Input>,
    options: Options & { actor?: { page: Page } },
) {
    return Effect.gen(function* () {
        const transport = options.transport ?? {};
        const url = yield* resolveEndpoint(target.id, options);
        const encoded = yield* Schema.encodeEffect(target.input)(input).pipe(
            Effect.mapError(payloadError("input")),
        );
        const request = yield* writeRemoteRequest(
            url,
            target.kind,
            encoded,
            transport,
        );
        const fetch = (client: APIRequestContext) =>
            playwright(() =>
                client.fetch(url.href, {
                    ...request,
                    maxRedirects: 0,
                    maxRetries: 0,
                }),
            );
        const decode = (response: APIResponse) =>
            Effect.gen(function* () {
                const reply = yield* readResponse(response, false);
                const { outcomes } = yield* decodeRemoteReply(
                    reply,
                    target.kind,
                    1,
                    transport,
                    target.output,
                );
                const outcome = outcomes[0];
                if (outcome === undefined)
                    return yield* new RemoteProtocolError({
                        message: "Missing remote response",
                    });
                return outcome;
            });
        if (options.actor === undefined)
            return yield* withFreshRequest({ baseURL: url.href }, (client) =>
                Effect.flatMap(fetch(client), decode),
            );
        // Playwright cannot abort one API request independently of the context.
        // Drain the actor's request and release its reply without closing the actor.
        const client = options.actor.page.context().request;
        return yield* Effect.acquireUseRelease(
            fetch(client),
            decode,
            (response) => playwright(() => response.dispose()),
        );
    });
}
