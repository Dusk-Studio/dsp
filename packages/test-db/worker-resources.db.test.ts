import { Effect } from "effect";
import { expect, it } from "vitest";

import { redisCommands, resetTestDb } from "./index.ts";
import { openPostgres } from "./postgres.ts";
import { readTestWorker } from "./worker.ts";

it("restores committed data, schema and sequences from the template", () =>
    Effect.runPromise(
        Effect.gen(function* () {
            const { database, redis } = yield* readTestWorker;
            yield* resetTestDb(database);
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const db = yield* openPostgres(database.url);
                    yield* db.query(
                        "INSERT INTO public.items (name) VALUES ('local'); DELETE FROM public.reference; CREATE TABLE public.extra (id int)",
                    );
                }),
            );
            const start = performance.now();
            yield* resetTestDb(database);
            console.info(
                `[test-db] measured restore ${(performance.now() - start).toFixed(1)}ms`,
            );
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const db = yield* openPostgres(database.url);
                    expect(
                        (yield* db.query("SELECT id FROM public.reference")).rows,
                    ).toEqual([{ id: "template-row" }]);
                    expect(
                        (yield* db.query("SELECT * FROM public.items")).rows,
                    ).toEqual([]);
                    expect(
                        (yield* db.query(
                            "SELECT to_regclass('public.extra') AS extra",
                        )).rows,
                    ).toEqual([{ extra: null }]);
                    expect(
                        (yield* db.query(
                            "INSERT INTO public.items (name) VALUES ('fresh') RETURNING id",
                        )).rows,
                    ).toEqual([{ id: 1 }]);
                }),
            );
            if (redis) {
                yield* redisCommands(redis.url, [["SET", "worker", "local"]]);
                expect(
                    yield* redisCommands(redis.url, [["GET", "worker"]]),
                ).toEqual(["local"]);
            }
        }),
    ));

it("fails a restore with the leaked transaction's pid, backend type, state and age", () =>
    Effect.runPromise(
        Effect.gen(function* () {
            const { database } = yield* readTestWorker;
            yield* resetTestDb(database);
            yield* Effect.scoped(
                Effect.gen(function* () {
                    const blocker = yield* openPostgres(database.url);
                    const { rows } = yield* blocker.query<{ pid: number }>(
                        "SELECT pg_backend_pid() AS pid",
                    );
                    yield* blocker.query(
                        "BEGIN; INSERT INTO public.items (name) VALUES ('leak')",
                    );
                    const error = yield* resetTestDb(database).pipe(Effect.flip);
                    expect(error).toMatchObject({
                        _tag: "TestDatabaseLeakError",
                        message: expect.stringContaining(
                            `pid ${rows[0]?.pid} client backend idle in transaction for`,
                        ),
                        sessions: [
                            {
                                pid: rows[0]?.pid,
                                backend_type: "client backend",
                                state: "idle in transaction",
                                seconds: expect.any(Number),
                            },
                        ],
                    });
                    // The leak is still connected and usable: restore never kills it.
                    expect(
                        (yield* blocker.query("SELECT 1 AS alive")).rows,
                    ).toEqual([{ alive: 1 }]);
                    yield* blocker.query("ROLLBACK");
                }),
            );
            yield* resetTestDb(database);
        }),
    ));
