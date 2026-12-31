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

it("rejects an undriven sleep even when the previous test moved its own clock", () =>
    expectLint(
        rule,
        `
        it.effect("driven", () => Effect.gen(function* () {
            yield* Effect.forkChild(Effect.sleep(10));
            yield* TestClock.adjust(10);
        }));
        it.effect("stuck", () => Effect.sleep(10));
    `,
        true,
    ));

it("allows a shared helper when the caller drives its clock", () =>
    expectLint(
        rule,
        `
        const delay = () => Effect.sleep(10);
        it.effect("driven", () => Effect.gen(function* () {
            yield* Effect.forkChild(delay());
            yield* TestClock.setTime(10);
        }));
    `,
        false,
    ));

it.each([
    ["cart.spec.ts", "await page.waitForTimeout(100)"],
    ["tests/motion.ts", "await tab.waitForTimeout(100)"],
    ["tests/pages/cart.ts", "await this.page.waitForTimeout(100)"],
])("rejects Playwright sleeps in %s", (file, source) =>
    expectLint(rule, source, true, [], file),
);

it("allows real motion samples and locator deadlines", () =>
    expectLint(
        rule,
        'await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve(scrollY)))); await tab.locator("main").waitFor({ timeout: 1000 })',
        false,
        [],
        "motion.spec.ts",
    ));
