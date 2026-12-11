import { describe, it } from "vitest";

import { expectLint } from "../test-harness.ts";

describe("no-vi-mock-own-module", () => {
    it("reports the prohibited case", () =>
        expectLint("no-vi-mock-own-module", 'vi.mock("./module");', true));
    it("allows the supported case", () =>
        expectLint("no-vi-mock-own-module", 'vi.mock("third-party");', false));
});
it("detects configured package prefixes", () => {
    expectLint(
        "no-vi-mock-own-module",
        'vi.mock("@pkg/internal")',
        true,
        [{ ownPrefixes: ["@pkg/"] }],
        "tests/example.ts",
    );
    expectLint("no-vi-mock-own-module", 'vi.mock("@other/external")', false, [
        { ownPrefixes: ["@pkg/"] },
    ]);
});

it("detects dynamic import mock paths", () =>
    expectLint("no-vi-mock-own-module", 'vi.mock(import("./module"))', true));
