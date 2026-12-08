import { resetTestDb } from "@dusk/test-db";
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
                resetTestDb({
                    afterReset: (db) =>
                        db
                            .query<{ id: number }>(
                                "INSERT INTO public.items (name) VALUES ('fresh') RETURNING id",
                            )
                            .pipe(
                                Effect.tap(({ rows }) =>
                                    Effect.sync(() => {
                                        inserts.push(rows[0]!.id);
                                    }),
                                ),
                                Effect.asVoid,
                            ),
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
