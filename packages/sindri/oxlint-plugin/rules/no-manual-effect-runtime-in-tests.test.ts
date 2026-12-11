import { describe, it } from "vitest";

import { expectLint } from "../test-harness.ts";

describe("no-manual-effect-runtime-in-tests", () => {
    it("reports the prohibited case", () =>
        expectLint(
            "no-manual-effect-runtime-in-tests",
            "Effect.runPromise(program);",
            true,
        ));
    it("allows the supported case", () =>
        expectLint(
            "no-manual-effect-runtime-in-tests",
            "Effect.map(program, f);",
            false,
        ));
});
it("applies per-file ceilings", () => {
    const source = "Effect.runSync(a); ManagedRuntime.make(b);";
    expectLint(
        "no-manual-effect-runtime-in-tests",
        source,
        false,
        [{ ceilings: { "tests/**": 2 } }],
        "tests/example.ts",
    );
    expectLint(
        "no-manual-effect-runtime-in-tests",
        source,
        true,
        [{ ceilings: { "tests/**": 1 } }],
        "tests/example.ts",
    );
    expectLint(
        "no-manual-effect-runtime-in-tests",
        source,
        false,
        [],
        "src/example.ts",
    );
});
