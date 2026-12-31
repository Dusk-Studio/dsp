import { it } from "vitest";

import { expectLint } from "../test-harness.ts";

const rule = "no-polling-loop-in-tests";
it.each([
    "while (!ready) { await new Promise(resolve => setTimeout(resolve, 10)); }",
    "while (events.length < 1) { await Promise.resolve(); }",
    "for (let i = 0; i < 10; i++) { if (ready) break; yield* Effect.yieldNow; }",
    "do { yield* Effect.sleep(1); } while (count < limit);",
])("rejects scheduler ticks used as a readiness signal — %s", (source) =>
    expectLint(rule, `async function* wait() { ${source} }`, true),
);

it("allows fixed flushes and loops that consume a signal", () =>
    expectLint(
        rule,
        `
        for (let i = 0; i < 3; i++) await Promise.resolve();
        while (pending) await queue.take();
        while (pending) register(async () => { await Promise.resolve(); });
    `,
        false,
    ));
