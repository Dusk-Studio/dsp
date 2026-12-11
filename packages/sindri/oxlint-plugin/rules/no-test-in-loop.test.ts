import { describe, it } from "vitest";

import { expectLint } from "../test-harness.ts";

describe("no-test-in-loop", () => {
    it("reports the prohibited case", () =>
        expectLint(
            "no-test-in-loop",
            'for (const x of xs) { it("a", () => {}); }',
            true,
        ));
    it("allows the supported case", () =>
        expectLint("no-test-in-loop", 'it.each(xs)("a", () => {});', false));
});
