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

it.each(["@playwright/test", "playwright/test"])(
    "allows parameterized Playwright tests from %s",
    (source) =>
        expectLint(
            rule,
            `import { test } from "${source}"; for (const row of rows) test(row.name, run)`,
            false,
            [],
            "cart.spec.ts",
        ),
);

it("allows fixture imports only in configured Playwright paths", () => {
    const source =
        'import {test} from "./fixtures"; for (const row of rows) test(row.name, run)';
    const options = [{ playwright: ["**/e2e/*.spec.ts"] }];
    expectLint(rule, source, false, options, "e2e/cart.spec.ts");
    expectLint(rule, source, true, options, "unit/cart.spec.ts");
});

it("keeps Vitest loops blocked beside Playwright imports", () =>
    expectLint(
        rule,
        'import {expect} from "@playwright/test"; import {test} from "vitest"; for (const row of rows) test(row.name, run)',
        true,
        [{ playwright: ["**/*.spec.ts"] }],
        "cart.spec.ts",
    ));
