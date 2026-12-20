import { readTestWorker } from "@dusk/test-db/worker";
import { sql as drizzleSql } from "drizzle-orm";
import { date, integer, pgTable, timestamp } from "drizzle-orm/pg-core";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { Client, Pool, Query, types, type PoolConfig } from "pg";
import { expect, test, vi } from "vitest";

import { layer, makeEffectDb, SqlClientTag } from "./index.ts";

const items = pgTable("drizzle_effect_items", {
    id: integer().primaryKey(),
});
const schema = { items };
const dates = pgTable("drizzle_effect_dates", {
    day: date().notNull(),
    at: timestamp().notNull(),
});

async function withBridge(
    max: number,
    body: (
        runtime: ManagedRuntime.ManagedRuntime<SqlClientTag, unknown>,
        observer: Client,
    ) => Promise<void>,
    statementTimeoutMs = 3_000,
    poolConfig: PoolConfig = {},
) {
    const { database } = Effect.runSync(readTestWorker);
    const observer = new Client({ connectionString: database.url });
    const runtime = ManagedRuntime.make(
        layer({
            pool: { connectionString: database.url, max, ...poolConfig },
            statementTimeoutMs,
            cleanupTimeoutMs: 500,
        }),
    );
    await observer.connect();
    try {
        await body(runtime, observer);
    } finally {
        await runtime.dispose();
        await observer.end();
    }
}

async function active(observer: Client, marker: string) {
    return vi.waitFor(async () => {
        const { rows } = await observer.query<{ pid: number }>(
            "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND state = 'active' AND query LIKE $1 AND pid <> pg_backend_pid()",
            [`%${marker}%`],
        );
        expect(rows).toHaveLength(1);
        return rows[0]?.pid;
    });
}

const createItems = (client: Client) =>
    client.query(
        "CREATE TABLE IF NOT EXISTS drizzle_effect_items (id integer primary key)",
    );

test("Drizzle and raw SQL see each other's writes and commit on one connection", () =>
    withBridge(1, async (runtime, observer) => {
        await createItems(observer);
        await runtime.runPromise(
            Effect.gen(function* () {
                const sql = yield* SqlClientTag;
                const db = yield* makeEffectDb(schema);
                yield* sql.withTransaction(
                    Effect.gen(function* () {
                        yield* db.insert(items).values({ id: 11 });
                        expect(
                            yield* sql`SELECT id FROM drizzle_effect_items WHERE id = 11`,
                        ).toEqual([{ id: 11 }]);
                        yield* sql`INSERT INTO drizzle_effect_items VALUES (12)`;
                        expect(
                            yield* db.execute(
                                drizzleSql`SELECT id FROM drizzle_effect_items WHERE id = 12`,
                            ),
                        ).toEqual([{ id: 12 }]);
                        expect(
                            yield* db.select().from(items).orderBy(items.id),
                        ).toEqual([{ id: 11 }, { id: 12 }]);
                    }),
                );
            }),
        );
        expect(
            (
                await observer.query(
                    "SELECT id FROM drizzle_effect_items WHERE id IN (11, 12) ORDER BY id",
                )
            ).rows,
        ).toEqual([{ id: 11 }, { id: 12 }]);
    }));

test("a failed savepoint rolls back its writes and an outer failure rolls back both APIs", () =>
    withBridge(1, async (runtime, observer) => {
        await createItems(observer);
        const outer = new Error("outer failure");
        const inner = new Error("savepoint failure");
        const result = await runtime.runPromise(
            Effect.gen(function* () {
                const sql = yield* SqlClientTag;
                const db = yield* makeEffectDb(schema);
                return yield* Effect.result(
                    sql.withTransaction(
                        Effect.gen(function* () {
                            yield* db.insert(items).values({ id: 21 });
                            expect(
                                yield* Effect.result(
                                    sql.withTransaction(
                                        Effect.andThen(
                                            sql`INSERT INTO drizzle_effect_items VALUES (22)`,
                                            Effect.fail(inner),
                                        ),
                                    ),
                                ),
                            ).toMatchObject({ _tag: "Failure", failure: inner });
                            expect(
                                yield* sql`SELECT id FROM drizzle_effect_items WHERE id BETWEEN 21 AND 23`,
                            ).toEqual([{ id: 21 }]);
                            yield* sql`INSERT INTO drizzle_effect_items VALUES (23)`;
                            return yield* Effect.fail(outer);
                        }),
                    ),
                );
            }),
        );
        expect(result).toMatchObject({ _tag: "Failure", failure: outer });
        expect(
            (
                await observer.query(
                    "SELECT id FROM drizzle_effect_items WHERE id BETWEEN 21 AND 23",
                )
            ).rows,
        ).toEqual([]);
    }));

test("a parameter pg cannot serialize fails the statement and rolls back", () =>
    withBridge(1, async (runtime, observer) => {
        await createItems(observer);
        const cause = new Error("cannot serialize");
        const unserializable = {
            toPostgres() {
                throw cause;
            },
        };
        const result = await runtime.runPromise(
            Effect.gen(function* () {
                const sql = yield* SqlClientTag;
                return yield* Effect.flip(
                    sql.withTransaction(
                        Effect.andThen(
                            sql`INSERT INTO drizzle_effect_items VALUES (31)`,
                            sql.unsafe("SELECT $1::integer", [unserializable]),
                        ),
                    ),
                );
            }),
        );
        expect(result._tag).toBe("SqlError");
        expect(result.reason.cause).toBe(cause);
        expect(
            (
                await observer.query(
                    "SELECT id FROM drizzle_effect_items WHERE id = 31",
                )
            ).rows,
        ).toEqual([]);
    }));

test("a savepoint rejects overlapping parent SQL and sibling savepoints", () =>
    withBridge(
        1,
        async (runtime, observer) => {
            await createItems(observer);
            const opened = Deferred.makeUnsafe<void>();
            const finish = Deferred.makeUnsafe<void>();
            const rollback = new Error("rollback child");
            await runtime.runPromise(
                Effect.gen(function* () {
                    const sql = yield* SqlClientTag;
                    yield* sql.withTransaction(
                        Effect.gen(function* () {
                            const child = yield* Effect.forkChild(
                                Effect.result(
                                    sql.withTransaction(
                                        Effect.gen(function* () {
                                            yield* sql.withTransaction(
                                                sql`INSERT INTO drizzle_effect_items VALUES (61)`,
                                            );
                                            yield* Deferred.succeed(
                                                opened,
                                                undefined,
                                            );
                                            yield* Deferred.await(finish);
                                            return yield* Effect.fail(rollback);
                                        }),
                                    ),
                                ),
                            );
                            yield* Deferred.await(opened).pipe(
                                Effect.timeout(500),
                            );

                            const parent = yield* Effect.result(
                                sql`INSERT INTO drizzle_effect_items VALUES (62)`,
                            );
                            const sibling = yield* Effect.result(
                                sql.withTransaction(sql`SELECT 1`),
                            ).pipe(Effect.timeoutOption(150));
                            yield* Deferred.succeed(finish, undefined);
                            expect(yield* Fiber.join(child)).toMatchObject({
                                _tag: "Failure",
                                failure: rollback,
                            });
                            expect.soft(parent).toMatchObject({
                                _tag: "Failure",
                                failure: { _tag: "SqlError" },
                            });
                            expect.soft(sibling).toMatchObject({
                                _tag: "Some",
                                value: {
                                    _tag: "Failure",
                                    failure: { _tag: "SqlError" },
                                },
                            });
                            yield* sql`INSERT INTO drizzle_effect_items VALUES (63)`;
                        }),
                    );
                }),
            );
            expect(
                (
                    await observer.query(
                        "SELECT id FROM drizzle_effect_items WHERE id BETWEEN 61 AND 63",
                    )
                ).rows,
            ).toEqual([{ id: 63 }]);
        },
        75,
    ));

test("another bridge's savepoint doesn't take over this bridge's savepoint", () =>
    withBridge(1, async (runtime) => {
        const { database } = Effect.runSync(readTestWorker);
        const other = ManagedRuntime.make(
            layer({ pool: { connectionString: database.url, max: 1 } }),
        );
        try {
            const otherSql = await other.runPromise(SqlClientTag);
            const result = await runtime.runPromise(
                Effect.gen(function* () {
                    const sql = yield* SqlClientTag;
                    return yield* sql.withTransaction(
                        sql.withTransaction(
                            otherSql.withTransaction(
                                otherSql.withTransaction(sql`SELECT 1 AS one`),
                            ),
                        ),
                    );
                }),
            );
            expect(result).toEqual([{ one: 1 }]);
        } finally {
            await other.dispose();
        }
    }));

test("a caught SQL error fails the savepoint and restores the parent transaction", () =>
    withBridge(1, async (runtime, observer) => {
        await createItems(observer);
        await runtime.runPromise(
            Effect.gen(function* () {
                const sql = yield* SqlClientTag;
                yield* sql.withTransaction(
                    Effect.gen(function* () {
                        const error = yield* Effect.flip(
                            sql.withTransaction(
                                Effect.gen(function* () {
                                    yield* sql`INSERT INTO drizzle_effect_items VALUES (71)`;
                                    yield* Effect.ignore(sql`SELECT 1 / 0`);
                                }),
                            ),
                        );
                        expect(error.reason.cause).toMatchObject({
                            code: "25P02",
                        });
                        yield* sql`INSERT INTO drizzle_effect_items VALUES (72)`;
                    }),
                );
            }),
        );
        expect(
            (
                await observer.query(
                    "SELECT id FROM drizzle_effect_items WHERE id BETWEEN 71 AND 72",
                )
            ).rows,
        ).toEqual([{ id: 72 }]);
    }));

test("a stalled rollback returns a typed timeout and drops the failed transaction", () =>
    withBridge(
        1,
        async (runtime, observer) => {
            await createItems(observer);
            const submit = Query.prototype.submit;
            const stall = vi
                .spyOn(Query.prototype, "submit")
                .mockImplementation(function (this: Query, connection) {
                    if ("text" in this && this.text === "ROLLBACK") {
                        this.text = "SELECT pg_sleep(2)";
                    }
                    return submit.call(this, connection);
                });
            try {
                const bodyFailure = new Error("abort transaction");
                const exit = await runtime.runPromiseExit(
                    Effect.gen(function* () {
                        const sql = yield* SqlClientTag;
                        return yield* sql.withTransaction(
                            Effect.andThen(
                                sql`INSERT INTO drizzle_effect_items VALUES (81)`,
                                Effect.fail(bodyFailure),
                            ),
                        );
                    }),
                );
                expect(exit).toMatchObject({
                    _tag: "Failure",
                    cause: {
                        reasons: [
                            { _tag: "Fail", error: bodyFailure },
                            {
                                _tag: "Fail",
                                error: {
                                    _tag: "SqlError",
                                    reason: {
                                        cause: {
                                            _tag: "DrizzleEffectTimeout",
                                            operation: "statement",
                                        },
                                    },
                                },
                            },
                        ],
                    },
                });
            } finally {
                stall.mockRestore();
            }
            expect(
                (
                    await observer.query(
                        "SELECT id FROM drizzle_effect_items WHERE id = 81",
                    )
                ).rows,
            ).toEqual([]);
        },
        100,
    ));

test.each([0, 40])(
    "a supplied pool with a %i ms checkout timeout fails with a typed error",
    async (connectionTimeoutMillis) => {
        const { database } = Effect.runSync(readTestWorker);
        const pool = new Pool({
            connectionString: database.url,
            max: 1,
            connectionTimeoutMillis,
        });
        const held = await pool.connect();
        const runtime = ManagedRuntime.make(
            layer({ pool, acquireTimeoutMs: 150 }),
        );
        try {
            const failure = await runtime.runPromiseExit(
                Effect.gen(function* () {
                    const sql = yield* SqlClientTag;
                    return yield* sql`SELECT 1`;
                }),
            );
            // A 0 ms pool is refused at layer build, so only a real checkout can leave waiters.
            if (connectionTimeoutMillis > 0) expect(pool.waitingCount).toBe(0);
            expect(failure).toMatchObject({
                _tag: "Failure",
                cause: {
                    reasons: [
                        {
                            _tag: "Fail",
                            error: {
                                _tag: "SqlError",
                                reason:
                                    connectionTimeoutMillis === 0
                                        ? {
                                              _tag: "ConnectionError",
                                              message: expect.stringContaining(
                                                  "connectionTimeoutMillis",
                                              ),
                                          }
                                        : {
                                              _tag: "ConnectionError",
                                              cause: {
                                                  _tag: "DrizzleEffectTimeout",
                                                  operation: "acquire",
                                                  milliseconds:
                                                      connectionTimeoutMillis,
                                              },
                                          },
                            },
                        },
                    ],
                },
            });
        } finally {
            held.release();
            await runtime.dispose();
            await pool.end();
        }
    },
);

test("Drizzle maps DATE and TIMESTAMP in a non-UTC timezone and honors an explicit parser", async () => {
    const previousTimezone = process.env.TZ;
    process.env.TZ = "Europe/Amsterdam";
    try {
        const readDate = (poolConfig?: PoolConfig) =>
            withBridge(
                1,
                async (runtime) => {
                    const rows = await runtime.runPromise(
                        Effect.gen(function* () {
                            const sql = yield* SqlClientTag;
                            const db = yield* makeEffectDb({ dates });
                            return yield* sql.withTransaction(
                                Effect.gen(function* () {
                                    yield* sql`CREATE TEMP TABLE drizzle_effect_dates (day date, at timestamp)`;
                                    yield* sql`INSERT INTO drizzle_effect_dates VALUES ('2026-12-02', '2026-12-02 10:00:00')`;
                                    return yield* db.select().from(dates);
                                }),
                            );
                        }),
                    );
                    expect(rows).toMatchObject([
                        poolConfig
                            ? { day: "2026-12-03" }
                            : {
                                  day: "2026-12-02",
                                  at: new Date("2026-12-02T10:00:00.000Z"),
                              },
                    ]);
                },
                3_000,
                poolConfig,
            );
        await readDate();
        await readDate({
            types: {
                getTypeParser: (oid, format) =>
                    oid === 1082 && format !== "binary"
                        ? () => "2026-12-03"
                        : types.getTypeParser(oid, format),
            },
        });
    } finally {
        if (previousTimezone === undefined) delete process.env.TZ;
        else process.env.TZ = previousTimezone;
    }
});

test("interrupts only the active statement on its own backend with a full pool", () =>
    withBridge(2, async (runtime, observer) => {
        const { db, sql } = await runtime.runPromise(
            Effect.gen(function* () {
                return {
                    db: yield* makeEffectDb(schema),
                    sql: yield* SqlClientTag,
                };
            }),
        );
        const controller = new AbortController();
        const queueSibling = Deferred.makeUnsafe<void>();
        const siblingInterrupted = Deferred.makeUnsafe<void>();
        const interrupted = runtime.runPromiseExit(
            sql.withTransaction(
                Effect.gen(function* () {
                    yield* Effect.forkChild(
                        Effect.gen(function* () {
                            yield* Deferred.await(queueSibling);
                            const queued = yield* Effect.forkChild(
                                sql`SELECT 1 /* queued_sibling */`,
                                { startImmediately: true },
                            );
                            yield* Fiber.interrupt(queued);
                            yield* Deferred.succeed(
                                siblingInterrupted,
                                undefined,
                            );
                        }),
                    );
                    return yield* db.execute(
                        drizzleSql`SELECT pg_sleep(20) /* cancel_this */`,
                    );
                }),
            ),
            { signal: controller.signal },
        );
        const target = await active(observer, "cancel_this");
        await observer.query("SELECT pg_advisory_lock(8101)");
        const peer = runtime.runPromise(
            sql`SELECT pg_advisory_xact_lock(8101), 1 AS ok /* keep_this */`,
        );
        try {
            expect(await active(observer, "keep_this")).not.toBe(target);
            Deferred.doneUnsafe(queueSibling, Effect.void);
            await runtime.runPromise(
                Deferred.await(siblingInterrupted).pipe(Effect.timeout(500)),
            );
            expect(await active(observer, "cancel_this")).toBe(target);
            const start = performance.now();
            controller.abort();
            expect(Exit.hasInterrupts(await interrupted)).toBe(true);
            expect(performance.now() - start).toBeLessThan(1_000);
            expect(await active(observer, "keep_this")).not.toBe(target);
            expect(
                (
                    await observer.query(
                        "SELECT state FROM pg_stat_activity WHERE pid = $1",
                        [target],
                    )
                ).rows,
            ).toEqual([{ state: "idle" }]);
        } finally {
            controller.abort();
            await interrupted;
            await observer.query("SELECT pg_advisory_unlock(8101)");
            await expect(peer).resolves.toMatchObject([{ ok: 1 }]);
        }
    }));

test("an outstanding statement returns a tagged timeout within the configured bound", () =>
    withBridge(
        1,
        async (runtime, observer) => {
            await observer.query("SELECT pg_advisory_lock(8102)");
            try {
                const [db, sql] = await runtime.runPromise(
                    Effect.all([makeEffectDb(schema), SqlClientTag]),
                );
                const outstanding = db.execute(
                    drizzleSql`SELECT pg_advisory_xact_lock(8102) /* read_timeout */`,
                );
                const start = performance.now();
                const failure = await runtime.runPromise(
                    Effect.flip(sql.withTransaction(outstanding)),
                );
                expect(failure).toMatchObject({
                    _tag: "SqlError",
                    reason: {
                        _tag: "StatementTimeoutError",
                        cause: { _tag: "DrizzleEffectTimeout" },
                    },
                });
                expect(performance.now() - start).toBeLessThan(1_000);
                expect(
                    (
                        await observer.query(
                            "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND state = 'active' AND query LIKE '%read_timeout%' AND pid <> pg_backend_pid()",
                        )
                    ).rows,
                ).toEqual([]);

                // Catching the timeout does not turn Postgres's implicit rollback into a commit.
                const recovered = await runtime.runPromise(
                    Effect.flip(sql.withTransaction(Effect.ignore(outstanding))),
                );
                expect(recovered.reason.cause).toMatchObject({
                    message: "PostgreSQL rolled back instead of committing",
                });
            } finally {
                await observer.query("SELECT pg_advisory_unlock(8102)");
            }
        },
        150,
        { query_timeout: 30 },
    ));

test("an interrupted transaction rolls back and the same connection handles a later write", () =>
    withBridge(1, async (runtime, observer) => {
        await createItems(observer);
        const controller = new AbortController();
        const { db, sql } = await runtime.runPromise(
            Effect.gen(function* () {
                return {
                    db: yield* makeEffectDb(schema),
                    sql: yield* SqlClientTag,
                };
            }),
        );
        const interrupted = runtime.runPromiseExit(
            sql.withTransaction(
                Effect.gen(function* () {
                    yield* db.insert(items).values({ id: 51 });
                    yield* db.execute(
                        drizzleSql`SELECT pg_sleep(20) /* reuse_backend */`,
                    );
                }),
            ),
            { signal: controller.signal },
        );
        const pid = await active(observer, "reuse_backend");
        controller.abort();
        expect(Exit.hasInterrupts(await interrupted)).toBe(true);
        const backend = await runtime.runPromise(
            sql.withTransaction(
                Effect.gen(function* () {
                    yield* db.insert(items).values({ id: 52 });
                    return yield* sql`SELECT pg_backend_pid() AS pid`;
                }),
            ),
        );
        expect(backend).toEqual([{ pid }]);
        expect(
            (
                await observer.query(
                    "SELECT id FROM drizzle_effect_items WHERE id IN (51, 52)",
                )
            ).rows,
        ).toEqual([{ id: 52 }]);
    }));

test("owned pool finalizer waits for connected clients to finish closing before returning", async () => {
    const events: string[] = [];
    class DelayedEndClient extends Client {
        override end(): Promise<void>;
        override end(callback: (err: Error) => void): void;
        override end(callback?: (err: Error) => void): Promise<void> | void {
            if (callback) {
                setTimeout(() => {
                    super.end((err) => {
                        events.push("client.end");
                        callback(err);
                    });
                }, 30);
                return;
            }
            return new Promise<void>((resolve, reject) => {
                setTimeout(() => {
                    super.end((err) => {
                        events.push("client.end");
                        if (err) reject(err);
                        else resolve();
                    });
                }, 30);
            });
        }
    }
    const runtime = ManagedRuntime.make(
        layer({
            pool: {
                connectionString: Effect.runSync(readTestWorker).database.url,
                max: 1,
                Client: DelayedEndClient,
            },
        }),
    );
    await runtime.runPromise(
        Effect.flatMap(SqlClientTag, (sql) => sql`SELECT 1 AS ok`),
    );
    await runtime.dispose();
    events.push("disposed");
    expect(events).toEqual(["client.end", "disposed"]);
});

test("caps recurring parameterized shapes and keeps the original query with fresh values", () =>
    withBridge(1, async (runtime) => {
        await runtime.runPromise(
            Effect.gen(function* () {
                const sql = yield* SqlClientTag;
                const names = sql`select name from pg_prepared_statements`;
                const use = (n: number, v: number) =>
                    sql.unsafe<{ v: number }>(
                        "select $1::integer as v /* shape " + n + " */",
                        [v],
                    );
                yield* use(0, 1);
                expect(yield* names).toHaveLength(0);
                expect(yield* use(0, 2)).toEqual([{ v: 2 }]);
                expect(yield* names).toHaveLength(1);
                for (let i = 1; i <= 270; i++) {
                    yield* use(i, 1);
                    yield* use(i, 2);
                }
                expect(yield* names).toHaveLength(256);
                expect(yield* use(0, 9)).toEqual([{ v: 9 }]);
                expect(yield* use(270, 11)).toEqual([{ v: 11 }]);
                expect(yield* names).toHaveLength(256);
            }),
        );
    }));
test.each([1, 2])("recovers from a bind error after %i named-shape hits", (n) =>
    withBridge(1, async (runtime) => {
        await runtime.runPromise(
            Effect.gen(function* () {
                const sql = yield* SqlClientTag;
                const use = (v: unknown) =>
                    sql.unsafe<{ v: number }>("select $1::integer as v", [v]);
                for (let i = 0; i < n; i++) yield* use(i);
                const error = yield* Effect.flip(
                    use({
                        toPostgres() {
                            throw new Error("cannot serialize");
                        },
                    }),
                );
                expect(error._tag).toBe("SqlError");
                for (let i = 0; i < 3; i++)
                    expect(yield* use(i)).toEqual([{ v: i }]);
            }),
        );
    }),
);
