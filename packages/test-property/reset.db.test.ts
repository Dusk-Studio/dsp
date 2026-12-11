import { openPostgres, resetTestDb } from "@dusk/test-db";
import { readTestWorker } from "@dusk/test-db/worker";
import { Effect } from "effect";
import { expect, it } from "vitest";

import { checkProperty, fc } from "./index.ts";

it("resets persisted state before every property run", async () => {
    const inserts: number[] = [];
    const names: string[] = [];
    await Effect.runPromise(
        checkProperty({
            arbitrary: fc.string(),
            numRuns: 4,
            beforeEachRun: () =>
                Effect.gen(function* () {
                    const { database } = yield* readTestWorker;
                    yield* resetTestDb(database);
                    yield* Effect.scoped(
                        Effect.gen(function* () {
                            const db = yield* openPostgres(database.url);
                            const { rows } = yield* db.query<{ id: number }>(
                                "INSERT INTO public.items (name) VALUES ('fresh') RETURNING id",
                            );
                            for (const row of rows) inserts.push(row.id);
                        }),
                    );
                }),
            predicate: (name) =>
                Effect.sync(() => {
                    names.push(name);
                }),
            replay: {
                command: "pnpm test:db",
                file: "reset.db.test.ts",
                test: "resets persisted state before every property run",
            },
        }),
    );
    expect(inserts).toEqual([1, 1, 1, 1]);
    expect(names).toHaveLength(4);
});
