import { describe, it } from "vitest";

import { expectLint } from "../test-harness.ts";

describe("no-low-value-comments", () => {
    it.each([
        ["a section divider", "// --- Storage ---"],
        ["a test label", "// Arrange:"],
        ["an untracked task", "// TODO retry on disconnect"],
        ["a bare issue number", "// Fixed in #1234"],
        ["a duplicate type", "/** @param {string} key */"],
        ["an empty tag", "/** @returns */"],
        [
            "boilerplate",
            "/** @public Service construction is part of the canonical API */",
        ],
        ["commented code", "// const next = read();"],
        [
            "a declaration recited back to itself",
            "// Get the user names\nexport const getUserNames = read;",
        ],
        ["five consecutive lines", "// One\n// Two\n// Three\n// Four\n// Five"],
    ])("reports %s", (_, source) =>
        expectLint("no-low-value-comments", source, true),
    );
    it("preserves constraints, tracked tasks, directives and test markers", () =>
        expectLint(
            "no-low-value-comments",
            `
          // The upstream cursor expires on disconnect.
          export const cursor = read();
          // TODO #123 retry on disconnect

          // regression: #123

          // quarantine: #234

          // See owner/repo#345 for the wire format.

          // \x40effect-diagnostics-next-line floatingEffect:off -- intentional fixture
          run();
          /*! Copyright
           * one
           * two
           * three
           * four */
        `,
            false,
        ));
    it("keeps JSDoc types where JavaScript needs them", () =>
        expectLint(
            "no-low-value-comments",
            "/** @param {string} key */",
            false,
            [],
            "fixture.js",
        ));
});
