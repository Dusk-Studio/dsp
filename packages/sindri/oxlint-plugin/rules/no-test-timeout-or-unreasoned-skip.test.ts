import { it } from "vitest";

import { expectLint } from "../test-harness.ts";

const rule = "no-test-timeout-or-unreasoned-skip";

it.each([
    'it.effect("slow", run, 20_000)',
    'it.live.skipIf(false)("slow", run, 5000)',
    'test.each(rows)("slow", run, { timeout: 5000 })',
    'test("slow", { timeout: limit }, run)',
    'describe("again", { retry: 3 }, run)',
    'const opts = { retry: 2 }; test("checkout", opts, run)',
    'const opts = { timeout: 500 } as const; const copy = opts; it("checkout", run, copy)',
    "const opts = { testTimeout: 500 }; vi.setConfig(opts)",
    "beforeAll(setup, 30000)",
    "vi.setConfig({ testTimeout: 20000 })",
    "vi.setConfig({ retry: 1 })",
])("rejects an override even in a live suite — %s", (source) =>
    expectLint(rule, source, true, [], "provider.live.test.ts"),
);

it.each([
    'it.effect.skip("later", run)',
    'suite["skip"]("later", run)',
    'describe.only("today", run)',
    'xit("later", run)',
    'test.todo("eventually")',
    'test("later", { skip: true }, run)',
])("requires a quarantine record for %s", (source) =>
    expectLint(rule, source, true),
);

it.each([
    "// quarantine: VAL-123",
    "// quarantine: #42",
    "// quarantine: #42oops reason",
    "/* quarantine: #42 missing fixture */",
    "run(); // quarantine: #42 missing fixture",
    "// quarantine: #42 missing fixture\n",
])("rejects an incomplete or detached record — %s", (comment) =>
    expectLint(rule, `${comment}\nit.skip("later", run)`, true),
);

it("accepts an issue and reason directly above the registration", () =>
    expectLint(
        rule,
        '// quarantine: #42 Windows lacks the fixture\nit.effect.skip("later", run)',
        false,
    ));

it("allows platform gates and waitFor options", () =>
    expectLint(
        rule,
        'describe.skipIf(windows)("suite", () => test("runs", { skip: linux }, () => vi.waitFor(check, { timeout: 500 })))',
        false,
    ));

it("respects shadowed options instead of borrowing the outer retry", () =>
    expectLint(
        rule,
        'const opts = { retry: 2 }; describe("suite", () => { const opts = { skip: false }; test("checkout", opts, run) })',
        false,
    ));

it.each([
    "test.setTimeout(60_000)",
    "test.slow()",
    "test.describe.configure({ timeout: 5000 })",
    "const policy = { retries: 1 } satisfies Options; test.describe.configure(policy)",
])("rejects a Playwright override in a spec — %s", (source) =>
    expectLint(rule, source, true, [], "cart.spec.ts"),
);

it("rejects a slow helper in a test directory", () =>
    expectLint(rule, "test.slow(isMobile)", true, [], "tests/checkout.ts"));

it("allows locator deadlines, parallel describes and project defaults", () => {
    expectLint(
        rule,
        'test.describe.configure({mode:"parallel"}); await page.getByText("Ready").click({timeout: 2000})',
        false,
        [],
        "cart.spec.ts",
    );
    expectLint(
        rule,
        "export default defineConfig({timeout: 15_000, retries: 0})",
        false,
        [],
        "playwright.config.ts",
    );
});

it.each([
    'import { fit } from "./geometry"; fit(box, room, false)',
    "function fit(box, room) { return box.width <= room.width }; fit(box, room)",
    "function layout(fit) { fit(box, room, false) }",
])("leaves a locally bound geometry function alone — %s", (source) =>
    expectLint(rule, source, false),
);

it.each([
    'fit("focused", run)',
    'import {fit} from "vitest"; fit("focused", run)',
])("still rejects a focused Vitest registration — %s", (source) =>
    expectLint(rule, source, true),
);
