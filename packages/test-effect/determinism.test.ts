import { assert, it, layer } from "@effect/vitest";
import { Clock, Context, Effect } from "effect";

import { assertTestMode, deterministicIds, setInstant } from "./index.ts";

class Ids extends Context.Service<
    Ids,
    { readonly newId: Effect.Effect<string> }
>()("@dusk/test-effect/determinism.test/Ids") {}

layer(
    deterministicIds({ idTag: Ids, ids: ["first", "second"], prefix: "extra" }),
    {
        buildPerTest: true,
    },
)("deterministic ids", (it) => {
    it.effect("hands out scripted ids, then prefixed ones", () =>
        Effect.gen(function* () {
            const ids = yield* Ids;
            assert.deepStrictEqual(
                [yield* ids.newId, yield* ids.newId, yield* ids.newId],
                ["first", "second", "extra-3"],
            );
        }),
    );

    it.effect("starts a fresh sequence per build", () =>
        Effect.gen(function* () {
            const ids = yield* Ids;
            assert.strictEqual(yield* ids.newId, "first");
        }),
    );
});

it.effect("setInstant moves Effect's clock", () =>
    Effect.gen(function* () {
        yield* setInstant("2026-01-02T03:04:05Z");
        assert.strictEqual(
            yield* Clock.currentTimeMillis,
            Date.parse("2026-01-02T03:04:05Z"),
        );
    }),
);

it("refuses to run test helpers outside test mode", () => {
    assert.doesNotThrow(() => assertTestMode(true));
    assert.throws(() => assertTestMode(false), /NODE_ENV=test/);
});
