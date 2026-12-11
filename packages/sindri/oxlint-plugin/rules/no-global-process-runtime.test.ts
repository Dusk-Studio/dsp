import { describe, it } from "vitest";

import { expectLint } from "../test-harness.ts";

describe("no-global-process-runtime", () => {
    it("reports the prohibited case", () =>
        expectLint(
            "no-global-process-runtime",
            "Effect.runPromise(program);",
            true,
        ));
    it("allows the supported case", () =>
        expectLint(
            "no-global-process-runtime",
            "Effect.map(program, f);",
            false,
        ));
});
it("allows configured host paths", () =>
    expectLint(
        "no-global-process-runtime",
        "Effect.runSync(x)",
        false,
        [{ allow: ["hosts/**"] }],
        "hosts/main.ts",
    ));
