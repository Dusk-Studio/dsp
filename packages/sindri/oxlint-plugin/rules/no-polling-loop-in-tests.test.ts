import { describe, it } from "vitest";

import { expectLint } from "../test-harness.ts";

describe("no-polling-loop-in-tests", () => {
    it("reports the prohibited case", () =>
        expectLint(
            "no-polling-loop-in-tests",
            "while (!ready) { await new Promise(resolve => setTimeout(resolve, 10)); }",
            true,
        ));
    it("allows the supported case", () =>
        expectLint("no-polling-loop-in-tests", "await ready;", false));
});
