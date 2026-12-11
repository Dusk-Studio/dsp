import { describe, it } from "vitest";

import { expectLint } from "../test-harness.ts";

describe("no-wall-clock-in-tests", () => {
    it("reports the prohibited case", () =>
        expectLint("no-wall-clock-in-tests", "Date.now();", true));
    it("allows the supported case", () =>
        expectLint("no-wall-clock-in-tests", "clock.now();", false));
});
