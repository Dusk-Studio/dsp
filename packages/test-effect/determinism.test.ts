import { Context, Effect } from "effect";
import { expect, it } from "vitest";

import { assertTestMode, deterministicTestLayer } from "./index.ts";

class Clock extends Context.Service<Clock, { now: Effect.Effect<Date> }>()(
    "test-effect/test/Clock",
) {}

class Ids extends Context.Service<Ids, { newId: Effect.Effect<string> }>()(
    "test-effect/test/Ids",
) {}

it("provides a fixed clock and fresh deterministic IDs per layer build", () => {
    const now = new Date("2026-01-02T03:04:05Z");
    const layer = deterministicTestLayer({
        clockTag: Clock,
        idTag: Ids,
        now,
        ids: ["first", "second"],
        fallbackIdPrefix: "extra",
    });
    const read = Effect.gen(function* () {
        const clock = yield* Clock;
        const ids = yield* Ids;
        return {
            now: yield* clock.now,
            ids: [yield* ids.newId, yield* ids.newId, yield* ids.newId],
        };
    }).pipe(Effect.provide(layer));
    const expected = { now, ids: ["first", "second", "extra-3"] };
    expect(Effect.runSync(read)).toEqual(expected);
    expect(Effect.runSync(read)).toEqual(expected);
});

it("refuses to run test helpers outside test mode", () => {
    expect(() => assertTestMode(true)).not.toThrow();
    expect(() => assertTestMode(false)).toThrow(/NODE_ENV=test/);
});
