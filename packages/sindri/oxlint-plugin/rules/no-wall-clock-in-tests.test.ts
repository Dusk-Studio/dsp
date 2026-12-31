import { it } from "vitest";

import { expectLint } from "../test-harness.ts";

const rule = "no-wall-clock-in-tests";
it.each([
    "Date.now()",
    "new Date()",
    "performance.now()",
    "process.hrtime()",
    'process.hrtime["bigint"]()',
])("rejects runner time from %s", (source) => expectLint(rule, source, true));

it("allows fixed epochs, controlled clocks and reads passed to vi.setSystemTime", () =>
    expectLint(
        rule,
        "new Date(0); clock.now(); vi.setSystemTime(Date.now()); Date[key]();",
        false,
    ));
