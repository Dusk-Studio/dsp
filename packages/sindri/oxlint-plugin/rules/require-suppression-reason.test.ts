import { describe, it } from "vitest";

import { expectLint } from "../test-harness.ts";

describe("require-suppression-reason", () => {
    it.each([
        "// @ts-expect-error",
        "// @ts-expect-error no delimiter",
        "// Nearby text is not a reason.\n// @ts-ignore",
        "// @ts-ignore: ",
        "/* @ts-nocheck */",
        "// \x40effect-diagnostics-next-line floatingEffect:off",
        "// \x40effect-diagnostics strictEffectProvide:off -- ",
        "/* eslint-disable no-console */",
        "// oxlint-disable-next-line no-console",
        "// An unrelated paragraph.\n\n// @ts-ignore",
        "run(); // trailing explanation\n// @ts-ignore",
        "//\n/* */\n// @ts-ignore",
    ])("rejects a suppression with no reason in %s", (source) =>
        expectLint("require-suppression-reason", source + "\nrun();", true),
    );
    it("accepts inline reasons and ignores enable directives", () =>
        expectLint(
            "require-suppression-reason",
            `
          /* eslint-disable no-console -- CLI output */
          // @ts-expect-error -- the fixture must pass malformed data
          run();
          // \x40effect-diagnostics-next-line floatingEffect:off -- deliberate failure fixture
          run();
          /* eslint-enable no-console */
        `,
            false,
        ));
});
