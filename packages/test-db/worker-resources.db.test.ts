import { Effect } from "effect";
import { expect, inject, it, vi } from "vitest";

import { redisCommands, resetTestDb } from "./index.ts";
import { openPostgres } from "./postgres.ts";
import { withDatabase } from "./target.ts";
import { readTestWorker } from "./worker.ts";

it("clones the template and resets mutable tables without affecting another worker", () =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const current = yield* readTestWorker;
                const other = Object.values(inject("duskTestResources")).find(
                    ({ database }) => database.name !== current.database.name,
                );
                if (other === undefined)
                    throw new Error("Expected a second worker claim");
                expect(process.env.DATABASE_URL).toBe(current.database.url);
                const db = yield* openPostgres(current.database.url);
                const peerDb = yield* openPostgres(other.database.url);

                expect(
                    (yield* db.query("SELECT id FROM public.reference")).rows,
                ).toEqual([{ id: "template-row" }]);
                expect(
                    (yield* db.query("SELECT id FROM public.items")).rows,
                ).toEqual([]);

                const localInsert =
                    "INSERT INTO public.items (name) VALUES ('local') RETURNING id";
                expect((yield* db.query(localInsert)).rows).toEqual([{ id: 1 }]);
                yield* peerDb.query(
                    "INSERT INTO public.items (name) VALUES ('peer')",
                );

                yield* resetTestDb({ keepTables: ["reference"] });
                expect(
                    (yield* db.query("SELECT id FROM public.items")).rows,
                ).toEqual([]);
                expect((yield* db.query(localInsert)).rows).toEqual([{ id: 1 }]);
                expect(
                    (yield* db.query("SELECT id FROM public.reference")).rows,
                ).toEqual([{ id: "template-row" }]);
                expect(
                    (yield* peerDb.query("SELECT name FROM public.items")).rows,
                ).toEqual([{ name: "peer" }]);

                if (current.redis === undefined || other.redis === undefined)
                    throw new Error(
                        "Set REDIS_URL to test dedicated Redis worker claims",
                    );
                yield* redisCommands(current.redis.url, [
                    ["SET", "worker", "local"],
                ]);
                yield* redisCommands(other.redis.url, [
                    ["SET", "worker", "peer"],
                ]);
                expect(
                    yield* redisCommands(current.redis.url, [["GET", "worker"]]),
                ).toEqual(["local"]);
                expect(
                    yield* redisCommands(other.redis.url, [["GET", "worker"]]),
                ).toEqual(["peer"]);
            }),
        ),
    ));

it("recovers a reset from a stale worker session and leaves other databases connected", async () => {
    const warn = vi.spyOn(console, "warn");
    try {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const { database } = yield* readTestWorker;
                    const other = Object.values(inject("duskTestResources")).find(
                        (worker) => worker.database.name !== database.name,
                    );
                    if (!other) throw new Error("Expected a second worker claim");
                    const blocker = yield* openPostgres(database.url);
                    const peer = yield* openPostgres(other.database.url);
                    const templateUrl = withDatabase(
                        database.url,
                        "dusk_shared_test",
                    );
                    const template = yield* openPostgres(templateUrl);
                    yield* template.query(
                        "BEGIN; LOCK TABLE public.items IN ACCESS SHARE MODE",
                    );
                    const { rows } = yield* blocker.query<{ pid: number }>(
                        "SELECT pg_backend_pid() AS pid",
                    );
                    const pid = rows[0]!.pid;
                    yield* blocker.query(
                        "INSERT INTO public.items (name) VALUES ('stale')",
                    );
                    yield* blocker.query("BEGIN");
                    yield* blocker.query(
                        "LOCK TABLE public.items IN ACCESS SHARE MODE",
                    );
                    const slowQuery = `SELECT pg_sleep(60) /* ${"x".repeat(200)} */`;
                    yield* blocker
                        .query(slowQuery)
                        .pipe(Effect.ignore, Effect.forkScoped);
                    yield* Effect.promise(() =>
                        vi.waitFor(
                            async () => {
                                const { rows } = await Effect.runPromise(
                                    peer.query(
                                        "SELECT pid FROM pg_stat_activity WHERE pid = $1 AND wait_event = 'PgSleep'",
                                        [pid],
                                    ),
                                );
                                expect(rows).toEqual([{ pid }]);
                            },
                            { timeout: 5_000 },
                        ),
                    );
                    yield* peer.query(
                        "BEGIN; LOCK TABLE public.items IN ACCESS SHARE MODE",
                    );

                    yield* resetTestDb({
                        keepTables: ["reference"],
                        lockTimeoutMs: 200,
                    });

                    yield* peer.query("ROLLBACK");
                    expect(
                        (yield* peer.query(
                            "SELECT pid FROM pg_stat_activity WHERE pid = $1",
                            [pid],
                        )).rows,
                    ).toEqual([]);
                    const templateReset = yield* resetTestDb({
                        target: {
                            nodeEnv: "test",
                            url: templateUrl,
                        },
                        lockTimeoutMs: 200,
                    }).pipe(Effect.flip);
                    expect(templateReset).toMatchObject({
                        _tag: "TestTargetError",
                        message: expect.stringContaining("idle in transaction"),
                    });
                    expect(
                        (yield* template.query("SELECT id FROM public.reference"))
                            .rows,
                    ).toEqual([{ id: "template-row" }]);
                    const db = yield* openPostgres(database.url);
                    expect(
                        (yield* db.query("SELECT id FROM public.items")).rows,
                    ).toEqual([]);
                    expect(warn).toHaveBeenCalledExactlyOnceWith(
                        `[test-db] Terminated backend on ${database.name}`,
                        {
                            pid,
                            state: "active",
                            seconds: expect.any(Number),
                            query: slowQuery.slice(0, 200),
                        },
                    );
                }),
            ),
        );
    } finally {
        warn.mockRestore();
    }
});

it("recovers a reset when a stale worker session holds only the identity sequence", async () => {
    const warn = vi.spyOn(console, "warn");
    try {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const { database } = yield* readTestWorker;
                    const blocker = yield* openPostgres(database.url);
                    const { rows } = yield* blocker.query<{ pid: number }>(
                        "SELECT pg_backend_pid() AS pid",
                    );
                    const pid = rows[0]!.pid;
                    // The table lock succeeds; only TRUNCATE ... RESTART IDENTITY needs the sequence.
                    yield* blocker.query(
                        "BEGIN; SELECT nextval('public.items_id_seq')",
                    );

                    yield* resetTestDb({
                        keepTables: ["reference"],
                        lockTimeoutMs: 200,
                    });

                    const db = yield* openPostgres(database.url);
                    expect(
                        (yield* db.query(
                            "SELECT pid FROM pg_stat_activity WHERE pid = $1",
                            [pid],
                        )).rows,
                    ).toEqual([]);
                    expect(
                        (yield* db.query<{ id: string }>(
                            "SELECT nextval('public.items_id_seq')::text AS id",
                        )).rows,
                    ).toEqual([{ id: "1" }]);
                    expect(warn).toHaveBeenCalledExactlyOnceWith(
                        `[test-db] Terminated backend on ${database.name}`,
                        {
                            pid,
                            state: "idle in transaction",
                            seconds: expect.any(Number),
                            query: expect.stringContaining("nextval"),
                        },
                    );
                }),
            ),
        );
    } finally {
        warn.mockRestore();
    }
});
