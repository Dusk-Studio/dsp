import { it } from "vitest";

import { expectLint } from "../test-harness.ts";

const rule = "no-real-time-wait-in-tests";

it.each([
    'it.live("wait", () => Effect.sleep(10))',
    'it("wait", () => Effect.delay(10))',
    'it.live.skipIf(false)("retry", () => Schedule.spaced(10))',
    'it.effect("wait", () => Effect.sleep(10)) // TestClock.adjust(10)',
    'it.layer(L, { excludeTestServices: true })(it => it.effect("wait", () => Effect.sleep(10))); TestClock.adjust(10)',
    "await new Promise(resolve => setTimeout(resolve, 10))",
    'import { setTimeout as pause } from "node:timers/promises"; await pause(5)',
    'import * as timers from "timers/promises"; await timers.setImmediate()',
])("rejects a wait the test clock cannot finish — %s", (source) =>
    expectLint(rule, source, true),
);

it("allows driven sleeps, event signals and callback timers", () =>
    expectLint(
        rule,
        `
        it.effect("expires", () => Effect.gen(function* () {
            const task = yield* Effect.forkChild(Effect.sleep(10));
            yield* TestClock.adjust(10);
            yield* Fiber.join(task);
        }));
        await ready;
        setTimeout(cleanup, 100);
    `,
        false,
    ));
