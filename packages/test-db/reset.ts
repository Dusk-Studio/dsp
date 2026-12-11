import { Clock, Data, Effect } from "effect";

import { openPostgres, type TestPostgres } from "./postgres.ts";
import {
    assertTestTarget,
    quoteIdentifier,
    TestTargetError,
    withDatabase,
} from "./target.ts";
import { lifecycleTimings } from "./timings.ts";
import {
    createWorkerCopy,
    isWorkerDatabaseName,
    lockTemplate,
    readTemplateAccess,
    workerCopyComment,
    type WorkerDatabase,
} from "./workers.ts";

export const resetTimings = lifecycleTimings();

export class TestDatabaseLeakError extends Data.TaggedError(
    "TestDatabaseLeakError",
)<{
    message: string;
    sessions: readonly {
        pid: number;
        backend_type: string | null;
        state: string | null;
        seconds: number | null;
    }[];
}> {}

export const requireNoSessions = Effect.fnUntraced(function* (
    db: TestPostgres,
    database: string,
) {
    const deadline = (yield* Clock.currentTimeMillis) + 2_000;
    while (true) {
        // Each query uses a new autocommit transaction and statistics snapshot.
        const { rows } = yield* db.query<{
            pid: number;
            state: string | null;
            seconds: number | null;
            usename: string | null;
            application_name: string | null;
            backend_type: string | null;
            backend_start: Date | null;
        }>(
            `SELECT pid, state, usename, application_name, backend_type, backend_start,
                    extract(epoch FROM now() - coalesce(xact_start, query_start, backend_start))::int AS seconds
             FROM pg_stat_activity WHERE datname = $1 AND (backend_type = 'client backend' OR backend_type IS NULL) ORDER BY pid`,
            [database],
        );
        if (rows.length === 0) return;
        const inconclusive = rows.every(
            (row) =>
                row.usename === null &&
                row.backend_type === null &&
                row.backend_start === null &&
                row.state === null &&
                (row.application_name === "" || row.application_name === null),
        );
        if (!inconclusive || (yield* Clock.currentTimeMillis) >= deadline) {
            const sessions = rows.map(
                ({ pid, backend_type, state, seconds }) => ({
                    pid,
                    backend_type,
                    state,
                    seconds,
                }),
            );
            return yield* new TestDatabaseLeakError({
                message: `Cannot restore ${database}: leaked sessions\n${sessions.map((row) => `pid ${row.pid} ${row.backend_type ?? "unknown backend"} ${row.state ?? "unknown"} for ${row.seconds}s`).join("\n")}`,
                sessions,
            });
        }
        yield* Effect.sleep(10);
    }
});

export const validateWorker = Effect.fnUntraced(function* (
    database: WorkerDatabase,
) {
    const target = yield* assertTestTarget({
        nodeEnv: process.env.NODE_ENV,
        url: database.url,
    });
    if (
        target.database !== database.name ||
        !isWorkerDatabaseName(target.database) ||
        database.template === database.name
    )
        return yield* new TestTargetError({
            message: "Restore requires the worker copy its URL names",
        });
    yield* assertTestTarget({
        nodeEnv: process.env.NODE_ENV,
        url: withDatabase(target.url, database.template),
    });
    return { ...database, url: target.url };
});

/** Refuse new connections before checking for leaks, closing the check/drop race. */
export const replaceWorkerDatabase = Effect.fnUntraced(function* (
    db: TestPostgres,
    source: string,
    worker: WorkerDatabase,
) {
    yield* db.query(
        "SELECT pg_advisory_lock(hashtext('dusk-test-db-restore'), hashtext($1))",
        [worker.name],
    );
    const access = yield* readTemplateAccess(db, worker.template);
    const { rows } = yield* db.query<{ comment: string | null }>(
        "SELECT shobj_description(oid, 'pg_database') AS comment FROM pg_database WHERE datname = $1",
        [worker.name],
    );
    if (rows.length && rows[0]?.comment !== workerCopyComment)
        return yield* new TestTargetError({
            message: `${worker.name} is not a worker database copy`,
        });
    const name = quoteIdentifier(worker.name);
    if (rows.length) {
        yield* db.query(`ALTER DATABASE ${name} ALLOW_CONNECTIONS false`);
        yield* requireNoSessions(db, worker.name).pipe(
            Effect.onError(() =>
                db
                    .query(`ALTER DATABASE ${name} ALLOW_CONNECTIONS true`)
                    .pipe(Effect.orDie),
            ),
        );
        yield* db.query(`DROP DATABASE ${name}`);
    }
    yield* createWorkerCopy(db, source, worker.name, access);
});

/** Restore the migrated template after all resources from the previous test close. */
export function resetTestDb(database: WorkerDatabase) {
    return resetTimings.measure(
        "restore",
        database.name,
        Effect.scoped(
            Effect.gen(function* () {
                const worker = yield* validateWorker(database);
                const db = yield* openPostgres(
                    withDatabase(worker.url, "postgres"),
                );
                yield* lockTemplate(db, worker.template);
                const access = yield* readTemplateAccess(db, worker.template);
                const template = quoteIdentifier(worker.template);
                yield* Effect.acquireRelease(
                    db.query(
                        `ALTER DATABASE ${template} ALLOW_CONNECTIONS false`,
                    ),
                    () =>
                        db
                            .query(
                                `ALTER DATABASE ${template} ALLOW_CONNECTIONS ${access.allowsConnections}`,
                            )
                            .pipe(Effect.orDie),
                );
                yield* requireNoSessions(db, worker.template);
                yield* replaceWorkerDatabase(db, worker.template, worker);
            }),
        ),
    );
}
