import { describe, it } from "vitest";

import { expectLint } from "../test-harness.ts";

describe("no-dom-test-environment", () => {
    it("reports the prohibited case", () =>
        expectLint("no-dom-test-environment", 'import "jsdom";', true));
    it("allows the supported case", () =>
        expectLint("no-dom-test-environment", 'import "vitest";', false));
});
