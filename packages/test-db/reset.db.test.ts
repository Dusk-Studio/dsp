import { Effect } from "effect";
import { Client } from "pg";
import { expect, it } from "vitest";

import { openPostgres } from "./postgres.ts";
import { requireNoSessions } from "./reset.ts";
import { withDatabase } from "./target.ts";
import { readTestWorker } from "./worker.ts";

it("ignores a real WAL sender but still rejects a leaked client", () =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { database } = yield* readTestWorker;
                const admin = yield* openPostgres(
                    withDatabase(database.url, "postgres"),
                );
                // Database replication mode starts a WAL sender without a slot or WAL changes.
                const url = new URL(database.url);
                url.searchParams.set("replication", "database");
                const sender = yield* Effect.acquireRelease(
                    Effect.sync(() => new Client({ connectionString: url.href })),
                    (client) => Effect.promise(() => client.end()),
                );
                yield* Effect.promise(() => sender.connect());
                const activity = yield* admin.query<{ backend_type: string }>(
                    "SELECT backend_type FROM pg_stat_activity WHERE datname = $1",
                    [database.name],
                );
                expect(activity.rows).toEqual([{ backend_type: "walsender" }]);
                yield* requireNoSessions(admin, database.name);

                yield* Effect.scoped(
                    Effect.gen(function* () {
                        const client = yield* openPostgres(database.url);
                        const { rows } = yield* client.query<{ pid: number }>(
                            "SELECT pg_backend_pid() AS pid /* private query marker */",
                        );
                        const error = yield* requireNoSessions(
                            admin,
                            database.name,
                        ).pipe(Effect.flip);
                        expect(error).toMatchObject({
                            _tag: "TestDatabaseLeakError",
                            sessions: [
                                {
                                    pid: rows[0]?.pid,
                                    backend_type: "client backend",
                                    state: "idle",
                                    seconds: expect.any(Number),
                                },
                            ],
                        });
                        expect(error.message).toContain("client backend");
                        expect(JSON.stringify(error)).not.toContain(
                            "private query marker",
                        );
                    }),
                );
                yield* requireNoSessions(admin, database.name);
            }),
        ),
    ));

it("rejects a client whose backend type is hidden from the observer", () =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { database } = yield* readTestWorker;
                const client = yield* openPostgres(database.url);
                const { rows } = yield* client.query<{ pid: number }>(
                    "SELECT pg_backend_pid() AS pid",
                );
                const observer = yield* openPostgres(
                    withDatabase(database.url, "postgres"),
                );
                // This built-in role has no permission to read other roles' session details.
                yield* observer.query("SET ROLE pg_read_all_settings");
                expect(
                    (yield* observer.query(
                        "SELECT backend_type FROM pg_stat_activity WHERE datname = $1",
                        [database.name],
                    )).rows,
                ).toEqual([{ backend_type: null }]);
                const error = yield* requireNoSessions(
                    observer,
                    database.name,
                ).pipe(Effect.flip);
                expect(error).toMatchObject({
                    _tag: "TestDatabaseLeakError",
                    sessions: [
                        {
                            pid: rows[0]?.pid,
                            backend_type: null,
                            state: null,
                            seconds: null,
                        },
                    ],
                });
                expect(error.message).toContain(
                    `pid ${rows[0]?.pid} unknown backend`,
                );
                expect((yield* client.query("SELECT 1 AS alive")).rows).toEqual([
                    { alive: 1 },
                ]);
            }),
        ),
    ));
