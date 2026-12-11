import { Config, ConfigProvider, Data, Effect, Option, Redacted } from "effect";

type ConnectionUrl = string | Redacted.Redacted<string>;

export type TestTargetInput = {
    nodeEnv?: string | undefined;
    url?: ConnectionUrl | undefined;
    redisUrl?: ConnectionUrl | undefined;
};

export class TestTargetError extends Data.TaggedError("TestTargetError")<{
    message: string;
}> {}

function parseUrl(value: ConnectionUrl, message: string) {
    return Effect.try({
        try: () => {
            const url = new URL(
                typeof value === "string" ? value : Redacted.value(value),
            );
            const username = decodeURIComponent(url.username);
            const password = decodeURIComponent(url.password);
            if (username.includes("\0") || password.includes("\0"))
                throw new Error();
            return { url, username, password };
        },
        catch: () => new TestTargetError({ message }),
    });
}

function isLoopback(url: URL) {
    return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

export const parseRedisTarget = Effect.fnUntraced(function* (
    value: ConnectionUrl,
) {
    const parsed = yield* parseUrl(
        value,
        "Test Redis requires a valid URL and credentials",
    );
    const { url, username, password } = parsed;
    if (url.protocol !== "redis:")
        return yield* new TestTargetError({
            message: "Test Redis must use a plaintext redis:// URL",
        });
    const index = Number(url.pathname.slice(1));
    if (
        !isLoopback(url) ||
        !/^\/[1-9]\d*$/.test(url.pathname) ||
        !Number.isSafeInteger(index) ||
        url.search ||
        url.hash ||
        (username && !password)
    )
        return yield* new TestTargetError({
            message:
                "Test Redis must use loopback and a dedicated database index greater than zero",
        });
    return { url, username, password, index };
});

/** Validate before opening a maintenance connection; never print the supplied URL. */
export const assertLoopbackPostgresUrl = Effect.fnUntraced(function* (
    value: ConnectionUrl,
) {
    const { url } = yield* parseUrl(
        value,
        "TEST_DATABASE_URL must be a valid PostgreSQL URL with valid credentials",
    );
    if (
        !["postgres:", "postgresql:"].includes(url.protocol) ||
        !isLoopback(url) ||
        url.search ||
        url.hash
    )
        return yield* new TestTargetError({
            message:
                "TEST_DATABASE_URL requires a loopback PostgreSQL URL with an empty query and fragment",
        });
    url.port ||= "5432";
    return url;
});

export const planTestTarget = Effect.fnUntraced(function* (
    input: TestTargetInput,
) {
    if (input.nodeEnv !== "test")
        return yield* new TestTargetError({
            message: "Database tests require NODE_ENV=test",
        });
    if (input.url === undefined || input.url === "")
        return yield* new TestTargetError({
            message: "TEST_DATABASE_URL is required",
        });
    const url = yield* assertLoopbackPostgresUrl(input.url);
    const database = yield* Effect.try({
        try: () => decodeURIComponent(url.pathname.slice(1)),
        catch: () =>
            new TestTargetError({
                message: "TEST_DATABASE_URL must name a valid database",
            }),
    });
    if (
        !/(^|[-_])test([-_]|$)/i.test(database) ||
        !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(database) ||
        Buffer.byteLength(database) > 63
    )
        return yield* new TestTargetError({
            message:
                "TEST_DATABASE_URL must name an explicit test database with a safe identifier",
        });
    const redis =
        input.redisUrl === undefined
            ? undefined
            : yield* parseRedisTarget(input.redisUrl);
    // Pin the port before pg can consult PGPORT.
    url.port ||= "5432";
    return { database, url: url.href, redis };
});

export function assertTestTarget(input: TestTargetInput) {
    return planTestTarget(input).pipe(
        Effect.map(({ database, url }) => ({ database, url })),
    );
}

const targetConfig = Config.all({
    nodeEnv: Config.option(Config.String("NODE_ENV")),
    url: Config.option(Config.Redacted("TEST_DATABASE_URL")),
    redisUrl: Config.option(Config.Redacted("REDIS_URL")),
}).pipe(
    Config.map(
        ({ nodeEnv, url, redisUrl }): TestTargetInput => ({
            nodeEnv: Option.getOrUndefined(nodeEnv),
            url: Option.getOrUndefined(url),
            redisUrl: Option.getOrUndefined(redisUrl),
        }),
    ),
);

/** Take a fresh snapshot after the runner assigns the worker environment. */
export const targetFromEnv = Effect.suspend(() =>
    targetConfig.parse(ConfigProvider.fromEnv({ preserveEmptyStrings: true })),
);

export function withDatabase(value: string, database: string): string {
    const url = new URL(value);
    url.pathname = `/${database}`;
    return url.href;
}

export function quoteIdentifier(identifier: string): string {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*(\.[a-zA-Z_][a-zA-Z0-9_]*)?$/.test(identifier))
        throw new TestTargetError({
            message: "Unsafe SQL identifier for test database operation",
        });
    return identifier
        .split(".")
        .map((part) => `"${part}"`)
        .join(".");
}
