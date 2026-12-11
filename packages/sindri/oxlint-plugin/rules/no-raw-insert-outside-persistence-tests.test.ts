import { describe, it } from "vitest";

import { expectLint } from "../test-harness.ts";

describe("no-raw-insert-outside-persistence-tests", () => {
    it("reports the prohibited case", () =>
        expectLint(
            "no-raw-insert-outside-persistence-tests",
            "db.insert(table);",
            true,
        ));
    it("allows the supported case", () =>
        expectLint(
            "no-raw-insert-outside-persistence-tests",
            "db.select().from(table);",
            false,
        ));
});
it("detects SQL and allows persistence paths", () => {
    expectLint(
        "no-raw-insert-outside-persistence-tests",
        "sql`INSERT INTO things VALUES (1)`",
        true,
    );
    expectLint(
        "no-raw-insert-outside-persistence-tests",
        "db.insert(table)",
        false,
        [{ allow: ["tests/persistence/**"] }],
        "tests/persistence/example.ts",
    );
    expectLint(
        "no-raw-insert-outside-persistence-tests",
        "db.insert(table)",
        false,
        [],
        "src/example.ts",
    );
});
