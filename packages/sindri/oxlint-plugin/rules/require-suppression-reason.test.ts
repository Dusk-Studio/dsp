import { describe, it } from "vitest";

import { expectLint } from "../test-harness.ts";

describe("require-suppression-reason", () => {
    it("reports the prohibited case", () =>
        expectLint(
            "require-suppression-reason",
            "// @ts-expect-error\nfoo();",
            true,
        ));
    it("allows the supported case", () =>
        expectLint(
            "require-suppression-reason",
            "// @ts-expect-error -- deliberate invalid input\nfoo();",
            false,
        ));
});
