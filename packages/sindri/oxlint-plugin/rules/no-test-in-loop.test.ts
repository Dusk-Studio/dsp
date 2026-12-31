import { it } from "vitest";

import { expectLint } from "../test-harness.ts";

const rule = "no-test-in-loop";

it.each(["it", "it.effect", "test.live", "describe"])(
    "rejects %s registrations inside a for loop",
    (name) =>
        expectLint(rule, `for (const row of rows) ${name}(row.name, run)`, true),
);

it("allows table registrations and loops in the test body", () =>
    expectLint(
        rule,
        'it.effect.each(rows)("case", run); test("all", () => { for (const row of rows) check(row); })',
        false,
    ));

it("allows node:test to live without each", () =>
    expectLint(
        rule,
        'import test from "node:test"; for (const row of rows) test(row.name, run)',
        false,
    ));
