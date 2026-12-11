import { Effect } from "effect";
import { expect, it } from "vitest";

import { lockWaiters, raceWhileLocked } from "./locks.ts";
import { openPostgres } from "./postgres.ts";
import { resetTestDb } from "./reset.ts";
import { readTestWorker } from "./worker.ts";

it("detects a blocked advisory session and joins it after releasing the holder", () =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { database } = yield* readTestWorker;
                yield* resetTestDb(database);
                const holder = yield* openPostgres(database.url);
                const contender = yield* openPostgres(database.url);
                const observer = yield* openPostgres(database.url);
                const { rows } = yield* holder.query<{ pid: number }>(
                    "SELECT pg_backend_pid() AS pid",
                );
                const holderPid = rows[0]?.pid;
                if (holderPid === undefined)
                    throw new Error("Missing holder PID");
                const value = yield* Effect.promise(() =>
                    raceWhileLocked({
                        hold: async (body) => {
                            await Effect.runPromise(
                                holder.query(
                                    "BEGIN; SELECT pg_advisory_xact_lock(876543)",
                                ),
                            );
                            try {
                                await body();
                            } finally {
                                await Effect.runPromise(holder.query("ROLLBACK"));
                            }
                        },
                        attempts: () =>
                            Effect.runPromise(
                                contender.query(
                                    "SELECT pg_advisory_xact_lock(876543)",
                                ),
                            ).then(() => "done"),
                        waiters: async () => {
                            const found = await Effect.runPromise(
                                lockWaiters(observer, { advisory: true }),
                            );
                            if (found.length) {
                                expect(found).toMatchObject([
                                    { in_transaction: true, waiting: 1 },
                                ]);
                                expect(
                                    await Effect.runPromise(
                                        lockWaiters(observer, {
                                            blockerPid: holderPid,
                                        }),
                                    ),
                                ).toHaveLength(1);
                            }
                            return found;
                        },
                        count: 1,
                    }),
                );
                expect(value).toBe("done");
                expect(yield* lockWaiters(observer, { advisory: true })).toEqual(
                    [],
                );
            }),
        ),
    ));
