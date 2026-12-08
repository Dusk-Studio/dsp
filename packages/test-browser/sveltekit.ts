import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

import { error, isHttpError, type Cookies } from "@sveltejs/kit";
import { serialize, type SerializeOptions } from "cookie";
import { Effect } from "effect";

/** Flat request cookie jar. Paths and domains do not scope reads within a server request. */
export function createCookieJar(initial: Record<string, string> = {}): Cookies {
    const jar = new Map(Object.entries(initial));
    const encode = (
        name: string,
        value: string,
        options: Parameters<Cookies["set"]>[2],
    ) => {
        if (typeof options.path !== "string")
            throw new Error("Cookie path is required");
        const defined = Object.fromEntries(
            Object.entries(options).filter(([, value]) => value !== undefined),
        ) as SerializeOptions;
        return serialize(name, value, {
            httpOnly: true,
            secure: true,
            sameSite: "lax",
            ...defined,
        });
    };
    return {
        get: (name) => jar.get(name),
        getAll: () => [...jar].map(([name, value]) => ({ name, value })),
        set: (name, value, options) => {
            encode(name, value, options);
            jar.set(name, value);
        },
        delete: (name, options) => {
            encode(name, "", options);
            jar.delete(name);
        },
        serialize: encode,
    };
}

/** Call before parsing a test-route body or doing any work. Never trust forwarded headers here. */
export function guardTestRoute(
    event: { request: Request; getClientAddress(): string },
    options: { testMode: boolean; secret: string; header?: string },
) {
    return Effect.try({
        try: () => requireTestRoute(event, options),
        catch: (cause) => {
            if (isHttpError(cause, 404)) return cause;
            throw cause;
        },
    });
}

function requireTestRoute(
    event: { request: Request; getClientAddress(): string },
    options: { testMode: boolean; secret: string; header?: string },
): void {
    let address = "";
    try {
        address = event.getClientAddress().toLowerCase();
    } catch {
        error(404, "Not found");
    }
    const kind = isIP(address);
    const ipv6 = kind === 6 ? new URL(`http://[${address}]/`).hostname : "";
    const loopback =
        (kind === 4 && address.startsWith("127.")) ||
        ipv6 === "[::1]" ||
        /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/u.test(ipv6);
    const supplied = event.request.headers.get(options.header ?? "x-test-secret");
    if (
        options.testMode !== true ||
        !loopback ||
        !options.secret ||
        !(supplied != null && supplied !== "")
    )
        error(404, "Not found");
    const expected = Buffer.from(options.secret);
    const actual = Buffer.from(supplied);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
        error(404, "Not found");
}
