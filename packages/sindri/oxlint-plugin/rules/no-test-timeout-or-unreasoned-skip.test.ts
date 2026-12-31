import { it } from "vitest";

import { expectLint } from "../test-harness.ts";

const rule = "no-test-timeout-or-unreasoned-skip";

it.each([
    'it.effect("slow", run, 20_000)',
    'it.live.skipIf(false)("slow", run, 5000)',
    'test.each(rows)("slow", run, { timeout: 5000 })',
    'test("slow", { timeout: limit }, run)',
    'describe("again", { retry: 3 }, run)',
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
