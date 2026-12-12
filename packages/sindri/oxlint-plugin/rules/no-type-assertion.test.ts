import { describe, it } from "vitest";

import { expectLint } from "../test-harness.ts";

describe("no-type-assertion", () => {
    it("reports `as` assertions", () =>
        expectLint(
            "no-type-assertion",
            "const value = input as string;",
            true,
            [],
            "src/codec.ts",
        ));

    it("reports `as unknown as T` chains", () =>
        expectLint(
            "no-type-assertion",
            "const value = input as unknown as string;",
            true,
            [],
            "src/codec.ts",
        ));

    it("reports angle-bracket assertions", () =>
        expectLint(
            "no-type-assertion",
            "const value = <string>input;",
            true,
            [],
            "src/codec.ts",
        ));

    it("allows `as const`", () =>
        expectLint(
            "no-type-assertion",
            'const value = { kind: "ok" } as const;',
            false,
            [],
            "src/codec.ts",
        ));

    it("allows `satisfies`", () =>
        expectLint(
            "no-type-assertion",
            "const value = { kind: 'ok' } satisfies { kind: string };",
            false,
            [],
            "src/codec.ts",
        ));

    it("allows inline suppression with a reason", () =>
        expectLint(
            "no-type-assertion",
            "// oxlint-disable-next-line dusk/no-type-assertion -- runtime boundary\nconst value = input as string;",
            false,
            [],
            "src/codec.ts",
        ));
});
