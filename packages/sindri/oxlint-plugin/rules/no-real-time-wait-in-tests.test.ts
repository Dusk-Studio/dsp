import { describe, it } from "vitest";

import { expectLint } from "../test-harness.ts";

describe("no-real-time-wait-in-tests", () => {
    it("reports the prohibited case", () =>
        expectLint(
            "no-real-time-wait-in-tests",
            "await new Promise(resolve => setTimeout(resolve, 10));",
            true,
        ));
    it("allows the supported case", () =>
        expectLint(
            "no-real-time-wait-in-tests",
            "await deferred.await();",
            false,
        ));
});
