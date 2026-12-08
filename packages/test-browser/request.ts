import { request, type APIRequestContext } from "@playwright/test";
import { Data, Effect } from "effect";

import { playwright } from "./playwright.ts";

export class FreshRequestError extends Data.TaggedError("FreshRequestError")<{
    readonly message: string;
    readonly cause?: unknown;
}> {}

/** Call once per credential row. The local scope owns the isolated context. */
export function withFreshRequest<A, E, R>(
    options: { baseURL: string },
    use: (client: APIRequestContext) => Effect.Effect<A, E, R>,
) {
    return Effect.gen(function* () {
        const baseURL = yield* credentialFreeURL(options.baseURL);
        return yield* Effect.acquireUseRelease(
            playwright(() => {
                const options = {
                    baseURL: baseURL.href,
                    extraHTTPHeaders: {},
                    storageState: { cookies: [], origins: [] },
                    httpCredentials: [],
                    clientCertificates: [],
                    maxRedirects: 0,
                };
                // Playwright Test fills absent keys from the project's use options.
                // Keep proxy present so it cannot inherit a proxy with credentials.
                Object.defineProperty(options, "proxy", {
                    value: undefined,
                    enumerable: true,
                });
                return request.newContext(options);
            }),
            (client) => Effect.scoped(Effect.suspend(() => use(client))),
            (client) => playwright(() => client.dispose()),
        );
    });
}

/** Native fetch exposes the untouched Web Response and has no cookie jar. */
export function createFreshFetch({ baseURL }: { baseURL: string }) {
    return (path: string, init?: RequestInit) =>
        Effect.gen(function* () {
            const base = yield* credentialFreeURL(baseURL);
            const url = yield* credentialFreeURL(path, base);
            return yield* Effect.tryPromise({
                try: (signal) =>
                    fetch(url, {
                        ...init,
                        credentials: "omit",
                        redirect: "manual",
                        signal:
                            init?.signal != null
                                ? AbortSignal.any([signal, init.signal])
                                : signal,
                    }),
                catch: (cause) =>
                    new FreshRequestError({
                        message: "Fresh fetch failed",
                        cause,
                    }),
            });
        });
}

function credentialFreeURL(value: string, base?: URL) {
    return Effect.try({
        try: () => {
            const url = new URL(value, base);
            if (url.username || url.password)
                throw new FreshRequestError({
                    message: "Request URL must not contain credentials",
                });
            return url;
        },
        catch: (cause) =>
            cause instanceof FreshRequestError
                ? cause
                : new FreshRequestError({
                      message: "Invalid request URL",
                      cause,
                  }),
    });
}
