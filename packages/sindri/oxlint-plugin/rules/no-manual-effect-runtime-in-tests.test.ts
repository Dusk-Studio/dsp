import { it } from "vitest";

import { expectLint } from "../test-harness.ts";

const rule = "no-manual-effect-runtime-in-tests";
const source = "Effect.runSync(a); ManagedRuntime.make(b);";

it.each([
    "runCallback",
    "runCallbackWith",
    "runFork",
    "runForkWith",
    "runPromise",
    "runPromiseExit",
    "runPromiseExitWith",
    "runPromiseWith",
    "runSync",
    "runSyncExit",
    "runSyncExitWith",
    "runSyncWith",
])("rejects Effect.%s inside the test runner", (method) =>
    expectLint(rule, `Effect.${method}(program);`, true),
);

it("rejects a second runtime behind bracket access", () =>
    expectLint(rule, 'ManagedRuntime["make"](layer);', true));

it("allows Effect tests and unrelated methods with a running start", () =>
    expectLint(
        rule,
        'it.effect("loads", () => Effect.succeed(1)); Effect.runtime();',
        false,
    ));

it("leaves production runtime boundaries alone", () =>
    expectLint(rule, source, false, [], "src/example.ts"));

it("counts manual runs and runtime creation against one file budget", () => {
    expectLint(rule, source, false, [{ maxOccurrences: 2 }]);
    expectLint(rule, source, true, [{ maxOccurrences: 1 }]);
});

it("keeps glob ceilings local to matching files", () => {
    const options = [{ ceilings: { "tests/**": 2 } }];
    expectLint(rule, source, false, options, "tests/example.ts");
    expectLint(rule, source, true, options, "src/example.spec.ts");
    expectLint(
        rule,
        source,
        true,
        [{ ceilings: { "tests/**": 1 } }],
        "tests/example.ts",
    );
});

it("keeps the tighter cap when both limits apply", () => {
    expectLint(rule, source, true, [
        { maxOccurrences: 2, ceilings: { "**/*.test.ts": 1 } },
    ]);
    expectLint(rule, source, true, [
        { maxOccurrences: 1, ceilings: { "**/*.test.ts": 2 } },
    ]);
});
