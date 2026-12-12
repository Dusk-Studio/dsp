import { Data, Effect, Redacted, Semaphore } from "effect";
import { Client, type QueryResult, type QueryResultRow } from "pg";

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
    const { rows } = yield* postgres("PostgreSQL backend PID", () =>
        client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"),
    );
    const pid = rows[0]?.pid;
    if (pid === undefined)
        return yield* postgresError("PostgreSQL backend PID", "Missing PID");
    const queries = yield* Semaphore.make(1);
    return {
        url,
        query<Row extends QueryResultRow>(sql: string, params?: unknown[]) {
            return Effect.callback<QueryResult<Row>, TestPostgresError>(
                (resume) => {
                    let query: Promise<QueryResult<Row>>;
                    try {
                        query = client.query<Row>(sql, params);
                    } catch (cause) {
                        resume(
                            Effect.fail(postgresError("PostgreSQL query", cause)),
                        );
                        return;
                    }
                    const settled = query.then(
                        (result) => resume(Effect.succeed(result)),
                        (cause: unknown) =>
                            resume(
                                Effect.fail(
                                    postgresError("PostgreSQL query", cause),
                                ),
                            ),
                    );
                    // Closing a socket does not stop a backend waiting for a lock.
                    // Await cancellation before disconnecting when the backend is reachable.
                    return postgres("PostgreSQL query cancellation", async () => {
                        const canceller = new Client({
                            connectionString: url,
                            connectionTimeoutMillis: 10_000,
                        });
                        canceller.on("error", () => {});
                        try {
                            await canceller.connect();
                            await canceller.query(
                                "SELECT pg_cancel_backend($1)",
                                [pid],
                            );
                            await settled;
                        } finally {
                            await canceller.end();
                        }
                    }).pipe(Effect.ignore);
                },
            ).pipe(queries.withPermits(1));
        },
    };
});

export type TestPostgres = Effect.Success<ReturnType<typeof openPostgres>>;
