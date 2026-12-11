import { Deferred, Effect, Fiber } from "effect";
import { expect, it } from "vitest";

import { openPostgres } from "./postgres.ts";
import { requireNoSessions } from "./reset.ts";
import { withDatabase } from "./target.ts";
import { readTestWorker } from "./worker.ts";

const witness = `SELECT 42::int AS pid, NULL::text AS state, NULL::int AS seconds,
    NULL::text AS usename, ''::text AS application_name, NULL::text AS backend_type,
    NULL::timestamptz AS backend_start, NULL::text AS wait_event, '<insufficient privilege>'::text AS query`;

it.each(["clears", "persists", "live"])(
    "confirms %s witnesses through the restore guard",
    (kind) =>
        Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const { database } = yield* readTestWorker;
                    const db = yield* openPostgres(
                        withDatabase(database.url, "postgres"),
                    );
                    let queries = 0;
                    const observed = {
                        ...db,
                        query: <Row extends import("pg").QueryResultRow>() => {
                            queries++;
                            const sql =
                                kind === "clears" && queries > 1
                                    ? `${witness} WHERE false`
                                    : kind === "live"
                                      ? witness.replace(
                                            "NULL::text AS usename",
                                            "'test'::text AS usename",
                                        )
                                      : witness;
                            return db.query<Row>(sql);
                        },
                    };
                    const result = yield* Effect.result(
                        requireNoSessions(observed, database.name),
                    );
                    if (kind === "clears") {
                        expect(result._tag).toBe("Success");
                        expect(queries).toBe(2);
                    } else {
                        expect(result._tag).toBe("Failure");
                        expect(queries).toBeGreaterThanOrEqual(1);
                        if (kind === "live") expect(queries).toBe(1);
                        else expect(queries).toBeGreaterThan(1);
                    }
                }),
            ),
        ),
);

it("interrupts an inconclusive guard while it waits", () =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { database } = yield* readTestWorker;
                const db = yield* openPostgres(
                    withDatabase(database.url, "postgres"),
                );
                const seen = yield* Deferred.make<void>();
                const observed = {
                    ...db,
                    query: <Row extends import("pg").QueryResultRow>() =>
                        db
                            .query<Row>(witness)
                            .pipe(
                                Effect.tap(() =>
                                    Deferred.succeed(seen, undefined),
                                ),
                            ),
                };
                const fiber = yield* Effect.forkChild(
                    requireNoSessions(observed, database.name),
                );
                yield* Deferred.await(seen);
                yield* Fiber.interrupt(fiber);
            }),
        ),
    ));
