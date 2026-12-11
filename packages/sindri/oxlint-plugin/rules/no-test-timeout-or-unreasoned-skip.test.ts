import { describe, it } from "vitest";

import { expectLint } from "../test-harness.ts";

describe("no-test-timeout-or-unreasoned-skip", () => {
    it("reports the prohibited case", () =>
        expectLint(
            "no-test-timeout-or-unreasoned-skip",
            'it.skip("a", () => {});',
            true,
        ));
    it("allows the supported case", () =>
        expectLint(
            "no-test-timeout-or-unreasoned-skip",
            '// quarantine: VAL-123\nit.skip("a", () => {});',
            false,
        ));
});
