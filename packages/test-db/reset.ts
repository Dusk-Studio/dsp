import { Clock, Data, Effect, Exit } from "effect";

import {
    openPostgres,
    TestPostgresError,
    type TestPostgres,
} from "./postgres.ts";
import {
    assertTestTarget,
    quoteIdentifier,
    targetFromEnv,
    TestTargetError,
    type TestTargetInput,
} from "./target.ts";
import { lifecycleTimings } from "./timings.ts";
import { isWorkerDatabase } from "./workers.ts";

export type ResetTestDbOptions<E = unknown, R = never> = {
    target?: TestTargetInput;
    keepTables?: readonly string[];
    beforeReset?: (db: TestPostgres) => Effect.Effect<void, E, R>;
    afterReset?: (db: TestPostgres) => Effect.Effect<void, E, R>;
    /** Table lock wait in milliseconds. Worker recovery can start after one second. */
    lockTimeoutMs?: number;
};

export const resetTimings = lifecycleTimings();

class ResetLockError extends Data.TaggedError("ResetLockError") {}

export function resetTestDb<E = never, R = never>(
    options: ResetTestDbOptions<E, R> = {},
) {
    const reset = Effect.scoped(
        Effect.gen(function* () {
            const target = yield* assertTestTarget(
                options.target ?? (yield* targetFromEnv),
            );
            const names = options.keepTables ?? [];
            yield* validateIdentifiers(names);
            const keep = new Set(
                names.map((name) =>
                    name.startsWith("public.") ? name.slice(7) : name,
                ),
            );
            const timeout = Math.max(
                1,
                Math.round(options.lockTimeoutMs ?? 15_000),
            );
            if (!Number.isSafeInteger(timeout))
                return yield* new TestTargetError({
                    message: "Reset lockTimeoutMs must be finite",
                });
            const db = yield* openPostgres(target.url);
            let canRecover = yield* isWorkerDatabase(db, target.database);
            const transaction = (wait: number) =>
                Effect.uninterruptibleMask((restore) =>
                    Effect.gen(function* () {
                        yield* db.query("BEGIN");
                        yield* Effect.gen(function* () {
                            yield* restore(
                                Effect.scoped(
                                    resetTables(db, keep, wait, options),
                                ),
                            );
                            yield* db.query("COMMIT");
                        }).pipe(
                            Effect.onExit((exit) =>
                                Exit.isFailure(exit)
                                    ? db.query("ROLLBACK").pipe(Effect.orDie)
                                    : Effect.void,
                            ),
                        );
                    }),
                );
            let deadlocks = 0;
            for (;;) {
                const wait = canRecover ? Math.min(timeout, 1_000) : timeout;
                const result = yield* Effect.result(transaction(wait));
                if (result._tag === "Success") return;
                const error = result.failure;
                if (error instanceof ResetLockError) {
                    const transactions = yield* openTransactions(db);
                    let reason = "";
                    if (canRecover) {
                        canRecover = false;
                        const recovery = yield* Effect.result(
                            disconnectWorkerSessions(db, target.database),
                        );
                        if (recovery._tag === "Success") continue;
                        reason = `\nWorker session cleanup failed: ${recovery.failure.message}`;
                    }
                    return yield* new TestTargetError({
                        message: `Reset timed out waiting for table locks. Open transactions in this database:\n${transactions}${reason}`,
                    });
                }
                if (
                    !(error instanceof TestPostgresError) ||
                    error.code !== "40P01"
                )
                    return yield* Effect.fail(error);
                deadlocks++;
                if (deadlocks === 3) return yield* Effect.fail(error);
                yield* Effect.sleep(deadlocks * 50);
            }
        }),
    );
    return resetTimings.measure("reset", "worker", reset);
}

function validateIdentifiers(names: readonly string[]) {
    return Effect.try({
        try: () => names.map(quoteIdentifier),
        catch: () =>
            new TestTargetError({
                message: "Unsafe SQL identifier for test database operation",
            }),
    });
}

function tableIdentifiers(tables: string[]) {
    return validateIdentifiers(tables.map((name) => `public.${name}`));
}

const resetTables = Effect.fnUntraced(function* <E, R>(
    db: TestPostgres,
    keep: Set<string>,
    timeout: number,
    options: ResetTestDbOptions<E, R>,
) {
    yield* db.query(`SET LOCAL lock_timeout = ${timeout}`);
    const { rows } = yield* db.query<{ name: string }>(
        "SELECT tablename AS name FROM pg_catalog.pg_tables WHERE schemaname = 'public' ORDER BY tablename",
    );
    const all = rows.map(({ name }) => name);
    if ([...keep].some((name) => !all.includes(name))) {
        return yield* new TestTargetError({
            message: "keepTables must name existing public tables",
        });
    }
    if (all.length) {
        yield* db
            .query(
                `LOCK TABLE ${(yield* tableIdentifiers(all)).join(", ")} IN ACCESS EXCLUSIVE MODE`,
            )
            .pipe(
                Effect.mapError((error) =>
                    error.code === "55P03" ? new ResetLockError() : error,
                ),
            );
    }
    const tables = all.filter((name) => !keep.has(name));
    if (tables.length) {
        // Check dependency paths to preserve kept tables and tables in other schemas.
        const { rows: reached } = yield* db.query<{
            schema: string;
            name: string;
        }>(
            `
            WITH RECURSIVE reached(oid) AS (
                SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])
                UNION
                SELECT edges.child FROM reached r JOIN (
                    SELECT confrelid AS parent, conrelid AS child FROM pg_constraint WHERE contype = 'f'
                    UNION SELECT inhparent AS parent, inhrelid AS child FROM pg_inherits
                ) edges ON edges.parent = r.oid
            )
            SELECT n.nspname AS schema, c.relname AS name FROM reached r
            JOIN pg_class c ON c.oid = r.oid JOIN pg_namespace n ON n.oid = c.relnamespace
        `,
            [tables],
        );
        if (
            reached.some((row) => row.schema !== "public" || keep.has(row.name))
        ) {
            return yield* new TestTargetError({
                message:
                    "Reset CASCADE would truncate a kept or non-public table",
            });
        }
    }
    if (options.beforeReset) yield* options.beforeReset(db);
    if (tables.length) {
        // RESTART IDENTITY also locks each owned sequence, which a stale peer can hold after nextval().
        yield* db
            .query(
                `TRUNCATE TABLE ${(yield* tableIdentifiers(tables)).join(", ")} RESTART IDENTITY CASCADE`,
            )
            .pipe(
                Effect.mapError((error) =>
                    error.code === "55P03" ? new ResetLockError() : error,
                ),
            );
    }
    if (options.afterReset) yield* options.afterReset(db);
});

const openTransactions = Effect.fnUntraced(function* (db: TestPostgres) {
    // Session metadata identifies holders without printing query text or parameters.
    const { rows } = yield* db.query<{
        pid: number;
        state: string | null;
        seconds: number;
    }>(
        `SELECT pid, state, extract(epoch FROM now() - xact_start)::int AS seconds
           FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid() AND xact_start IS NOT NULL
          ORDER BY xact_start`,
    );
    return rows.length
        ? rows
              .map(
                  (row) =>
                      `pid ${row.pid} ${row.state ?? "unknown"} for ${row.seconds}s`,
              )
              .join("\n")
        : "none still open";
});

// Postgres can hide the backend type for sessions owned by another role.
const workerSessions = `datname = $1 AND datname = current_database()
    AND pid <> pg_backend_pid()
    AND (backend_type = 'client backend' OR (backend_type IS NULL AND usename IS NOT NULL))`;

const disconnectWorkerSessions = Effect.fnUntraced(function* (
    db: TestPostgres,
    database: string,
) {
    const { rows } = yield* db
        .query<{
            pid: number;
            started: string | null;
            state: string | null;
            seconds: number | null;
            query: string | null;
        }>(
            `SELECT pid, backend_start::text AS started, state, left(query, 200) AS query,
                extract(epoch FROM now() - coalesce(xact_start, query_start, backend_start))::int AS seconds,
                pg_cancel_backend(pid)
           FROM pg_stat_activity WHERE ${workerSessions}`,
            [database],
        )
        .pipe(Effect.mapError(signalError("pg_cancel_backend")));
    if (!rows.length) return;

    for (const { started, pid, state, seconds, query } of rows) {
        const { rows: signalled } = yield* db
            .query<{ terminated: boolean }>(
                `SELECT pg_terminate_backend(pid) AS terminated
               FROM pg_stat_activity WHERE ${workerSessions}
                AND pid = $2 AND backend_start IS NOT DISTINCT FROM $3::timestamptz`,
                [database, pid, started],
            )
            .pipe(
                Effect.mapError(
                    signalError(`pg_terminate_backend for pid ${pid}`),
                ),
            );
        if (signalled[0]?.terminated)
            console.warn(`[test-db] Terminated backend on ${database}`, {
                pid,
                state,
                seconds,
                query,
            });
    }

    const pids = rows.map(({ pid }) => pid);
    const deadline = (yield* Clock.currentTimeMillis) + 5_000;
    for (;;) {
        const { rows: remaining } = yield* db.query<{ pid: number }>(
            `SELECT pid FROM pg_stat_activity WHERE ${workerSessions} AND pid = ANY($2::int[])`,
            [database, pids],
        );
        if (!remaining.length) return;
        if ((yield* Clock.currentTimeMillis) >= deadline)
            return yield* new TestTargetError({
                message: `Backends still connected after 5s: ${remaining.map(({ pid }) => pid).join(", ")}`,
            });
        yield* Effect.sleep(50);
    }
});

function signalError(operation: string) {
    return (error: TestPostgresError) =>
        new TestTargetError({
            message:
                error.code === "42501"
                    ? `${operation} denied. The reset role needs permission to signal the worker's backends.`
                    : `${operation}: ${error.message}`,
        });
}
