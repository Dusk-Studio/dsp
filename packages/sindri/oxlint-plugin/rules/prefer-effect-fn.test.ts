import { describe, it } from "vitest";

import { expectLint } from "../test-harness.ts";

describe("prefer-effect-fn", () => {
    it("reports the prohibited case", () =>
        expectLint(
            "prefer-effect-fn",
            'import * as Effect from "effect/Effect"; const f = () => Effect.gen(function* () {});',
            true,
        ));
    it("allows the supported case", () =>
        expectLint(
            "prefer-effect-fn",
            'import * as Effect from "effect/Effect"; const f = Effect.fn(function* () {});',
            false,
        ));
});
