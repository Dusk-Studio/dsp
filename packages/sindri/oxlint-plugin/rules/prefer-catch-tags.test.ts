import { describe, it } from "vitest";

import { expectLint } from "../test-harness.ts";

describe("prefer-catch-tags", () => {
    it("reports the prohibited case", () =>
        expectLint(
            "prefer-catch-tags",
            'import * as Effect from "effect/Effect"; Effect.catchTag("X", f);',
            true,
        ));
    it("allows the supported case", () =>
        expectLint(
            "prefer-catch-tags",
            'import * as Effect from "effect/Effect"; Effect.catchTags({ X: f });',
            false,
        ));
});
