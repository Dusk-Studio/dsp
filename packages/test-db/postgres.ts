import { Data, Effect, Redacted } from "effect";
import { Client, type QueryResultRow } from "pg";

export class TestPostgresError extends Data.TaggedError("TestPostgresError")<{
    message: string;
    code?: string;
    detail: Redacted.Redacted<unknown>;
}> {}

function postgresError(operation: string, cause: unknown) {
    const code =
        typeof cause === "object" &&
        cause !== null &&
        "code" in cause &&
        typeof cause.code === "string" &&
        /^(?:[0-9A-Z]{5}|E[A-Z]+)$/.test(cause.code)
            ? cause.code
            : undefined;
    return new TestPostgresError({
        message: code ? `${operation} failed (${code})` : `${operation} failed`,
        ...(code === undefined ? {} : { code }),
        detail: Redacted.make(cause),
    });
}

function postgres<A>(operation: string, run: () => Promise<A>) {
    return Effect.tryPromise({
        try: run,
        catch: (cause) => postgresError(operation, cause),
    });
}

/** A scoped native pg session. Closing it also releases its advisory locks. */
export const openPostgres = Effect.fnUntraced(function* (url: string) {
    const client = yield* Effect.acquireRelease(
        Effect.try({
            try: () => {
                const db = new Client({
                    connectionString: url,
                    connectionTimeoutMillis: 10_000,
                });
                // pg emits connection errors while idle as well as rejecting active queries.
                db.on("error", () => {});
                return db;
            },
            catch: (cause) => postgresError("PostgreSQL client creation", cause),
        }),
        (db) =>
            postgres("PostgreSQL disconnect", () => db.end()).pipe(Effect.orDie),
    );
    yield* postgres("PostgreSQL connect", () => client.connect());
    return {
        url,
        query<Row extends QueryResultRow>(sql: string, params?: unknown[]) {
            return postgres("PostgreSQL query", () =>
                client.query<Row>(sql, params),
            );
        },
    };
});

export type TestPostgres = Effect.Success<ReturnType<typeof openPostgres>>;
