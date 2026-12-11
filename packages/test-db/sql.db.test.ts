import { randomUUID } from "node:crypto";

import { layer } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import { afterAll, expect } from "vitest";

import { openPostgres } from "./postgres.ts";
import { scenario } from "./scenario.ts";
import { restoredSql } from "./sql.ts";
import { quoteIdentifier, withDatabase } from "./target.ts";
import { readTestWorker, workerLayer } from "./worker.ts";

layer(restoredSql().pipe(Layer.provide(workerLayer)), { buildPerTest: true })(
    "per-test restored SQL",
    (it) => {
        for (const test of ["first", "second"]) {
            it.effect(
                `${test} test starts clean and can commit a real transaction`,
                () =>
                    Effect.gen(function* () {
                        const sql = yield* SqlClient;
                        expect(yield* sql`SELECT name FROM public.items`).toEqual(
                            [],
                        );
                        yield* sql.withTransaction(
                            sql`INSERT INTO public.items (name) VALUES ('committed')`,
                        );
                        expect(yield* sql`SELECT name FROM public.items`).toEqual(
                            [{ name: "committed" }],
                        );
                    }),
            );
        }
    },
);

let builds = 0;
const world = scenario(
    `sql_${randomUUID().replaceAll("-", "")}`,
    (database) =>
        Effect.gen(function* () {
            builds++;
            const db = yield* openPostgres(database.url);
            yield* db.query(
                "INSERT INTO public.items (name) VALUES ('scenario')",
            );
        }),
    { key: "items-v1" },
);

layer(restoredSql(world).pipe(Layer.provide(workerLayer)), {
    buildPerTest: true,
})("per-test scenario SQL", (it) => {
    for (const test of ["first", "second"]) {
        it.effect(`${test} test restores one cached build`, () =>
            Effect.gen(function* () {
                const sql = yield* SqlClient;
                expect(yield* sql`SELECT name FROM public.items`).toEqual([
                    { name: "scenario" },
                ]);
                yield* sql`DELETE FROM public.items`;
                expect(builds).toBe(1);
            }),
        );
    }
});

afterAll(() =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const { database } = yield* readTestWorker;
                const admin = yield* openPostgres(
                    withDatabase(database.url, "postgres"),
                );
                const { rows } = yield* admin.query<{ name: string }>(
                    "SELECT datname AS name FROM pg_database WHERE shobj_description(oid, 'pg_database') = $1",
                    [`dusk-test-db scenario ${database.template}/${world.name}`],
                );
                for (const row of rows)
                    yield* admin.query(
                        `DROP DATABASE ${quoteIdentifier(row.name)}`,
                    );
            }),
        ),
    ),
);
