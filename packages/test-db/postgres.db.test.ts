import { Cause, Effect, Fiber } from "effect";
import { expect, it } from "vitest";

import { openPostgres } from "./postgres.ts";
import { quoteIdentifier, withDatabase } from "./target.ts";
import { readTestWorker } from "./worker.ts";

it("cancels a blocked statement before interruption returns", () =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { database } = yield* readTestWorker;
                const holder = yield* openPostgres(database.url);
                const contender = yield* openPostgres(database.url);
                const observer = yield* openPostgres(database.url);
                const { rows } = yield* contender.query<{ pid: number }>(
                    "SELECT pg_backend_pid() AS pid",
                );
                const pid = rows[0]?.pid;
                if (pid === undefined) throw new Error("Missing contender PID");

                yield* holder.query("SELECT pg_advisory_lock(876544)");
                const blocked = yield* contender
                    .query("SELECT pg_advisory_lock(876544)")
                    .pipe(Effect.forkChild);
                yield* Effect.promise(() =>
                    expect
                        .poll(async () => {
                            const { rows: locks } = await Effect.runPromise(
                                observer.query(
                                    `SELECT 1 FROM pg_locks WHERE pid = $1
                                        AND locktype = 'advisory' AND classid = 0
                                        AND objid = 876544 AND objsubid = 1 AND NOT granted`,
                                    [pid],
                                ),
                            );
                            return locks.length;
                        })
                        .toBe(1),
                );

                yield* Fiber.interrupt(blocked);

                const { rows: activity } = yield* observer.query<{
                    state: string;
                }>("SELECT state FROM pg_stat_activity WHERE pid = $1", [pid]);
                expect(activity.every((row) => row.state === "idle")).toBe(true);
                const { rows: locks } = yield* observer.query(
                    `SELECT granted FROM pg_locks WHERE pid = $1
                        AND locktype = 'advisory' AND classid = 0
                        AND objid = 876544 AND objsubid = 1`,
                    [pid],
                );
                expect(locks).toEqual([]);
                yield* holder.query("SELECT pg_advisory_unlock(876544)");
            }),
        ),
    ));

it("interrupts without a defect when the cancellation connection is refused", () =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { database } = yield* readTestWorker;
                const admin = yield* openPostgres(
                    withDatabase(database.url, "postgres"),
                );
                const holder = yield* openPostgres(database.url);
                const contender = yield* openPostgres(database.url);
                const { rows } = yield* contender.query<{ pid: number }>(
                    "SELECT pg_backend_pid() AS pid",
                );
                const pid = rows[0]?.pid;
                if (pid === undefined) throw new Error("Missing contender PID");
                yield* holder.query("SELECT pg_advisory_lock(876545)");
                const blocked = yield* contender
                    .query("SELECT pg_advisory_lock(876545)")
                    .pipe(Effect.forkChild);
                yield* Effect.promise(() =>
                    expect
                        .poll(async () => {
                            const { rows: locks } = await Effect.runPromise(
                                admin.query(
                                    `SELECT 1 FROM pg_locks WHERE pid = $1
                                        AND locktype = 'advisory' AND classid = 0
                                        AND objid = 876545 AND objsubid = 1 AND NOT granted`,
                                    [pid],
                                ),
                            );
                            return locks.length;
                        })
                        .toBe(1),
                );

                const name = quoteIdentifier(database.name);
                yield* Effect.acquireRelease(
                    admin.query(`ALTER DATABASE ${name} ALLOW_CONNECTIONS false`),
                    () =>
                        admin
                            .query(
                                `ALTER DATABASE ${name} ALLOW_CONNECTIONS true`,
                            )
                            .pipe(Effect.orDie),
                );
                const refused = yield* openPostgres(database.url).pipe(
                    Effect.scoped,
                    Effect.flip,
                );
                expect(refused.code).toBe("55000");

                yield* Fiber.interrupt(blocked);
                const exit = yield* Fiber.await(blocked);
                if (exit._tag !== "Failure")
                    throw new Error("Expected interrupted query");
                expect(Cause.hasInterrupts(exit.cause)).toBe(true);
                expect(Cause.hasDies(exit.cause)).toBe(false);
                expect(Cause.hasFails(exit.cause)).toBe(false);
                yield* holder.query("SELECT pg_advisory_unlock(876545)");
            }),
        ),
    ));
