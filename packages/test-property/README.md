# Property checks and probes

`@dusk/test-property` runs a fast-check property as one test case, with a printed replay command, and runs boundary probes against a protected path. Products own the arbitraries, invariants, seeds, credentials and protected-state reads.

Add it as a `workspace:*` development dependency and pin `fast-check` to 3.23.2 in the product catalog.

| Entry point                 | What it is                |
| --------------------------- | ------------------------- |
| `@dusk/test-property`       | `checkProperty` and `fc`  |
| `@dusk/test-property/probe` | `probe` and `checkReplay` |

For a standalone Schema-generated test, use Effect's `Arbitrary` with `@effect/vitest` instead.

## Property checks

```ts
import { it } from "@effect/vitest";
import { checkProperty, fc } from "@dusk/test-property";
import { Effect } from "effect";

it.live("keeps amounts nonnegative", () =>
    checkProperty({
        arbitrary: fc.integer({ min: 0, max: 1000 }),
        predicate: (amount) => Effect.succeed(applyFee(amount) >= 0),
        replay: {
            command: "pnpm test:unit",
            file: "src/amount.test.ts",
            test: "keeps amounts nonnegative",
        },
    }),
);
```

The predicate returns an Effect of `boolean | void`. Returning false or failing triggers shrinking. Executions run one at a time.

For a DB property, pass `beforeEachRun: () => resetTestDb({ afterReset: seed })`. It runs before every generated and shrink execution, against the worker's database.

| Option          | Default | Limit                 |
| --------------- | ------- | --------------------- |
| `seed`          | 4242    | 32-bit signed integer |
| `numRuns`       | 100     | 10,000                |
| `timeoutMs`     | 5,000   | 60,000                |
| `maxExecutions` | 10,000  | 100,000               |

A failure fails with `PropertyFailed`, whose message has the seed, the counterexample (up to 8,192 characters) and a replay command:

```
TEST_PROPERTY_SEED=… TEST_PROPERTY_PATH='…' TEST_PROPERTY_RUNS=… pnpm test:unit 'src/amount.test.ts' -t '^keeps amounts nonnegative$'
```

`TEST_PROPERTY_SEED`, `TEST_PROPERTY_RUNS` and `TEST_PROPERTY_PATH` override the options. `replay.test` is the full test name, including enclosing suites. For Playwright, set `runner: "playwright"` and `grepTitle` to the complete grep title, including project, file and tags. Invalid options fail with `PropertyConfigurationError`.

## Boundary probes

A probe sends a small matrix of requests at one protected path and checks that each one is refused without changing protected state. One probe is one test. Start the test with a positive control that shows the path works for the right caller.

```ts
import { createFreshFetch } from "@dusk/test-browser/request";
import { probe } from "@dusk/test-property/probe";
import { Effect } from "effect";

const client = createFreshFetch({ baseURL });
yield *
    probe({
        cases: [
            {
                name: "anonymous caller",
                credentialCategory: "absent",
                payloadCategory: "valid-operation",
                payload: { resourceId },
            },
        ],
        request: (row) =>
            Effect.gen(function* () {
                const response = yield* client("/api/protected", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(row.payload),
                });
                return {
                    status: response.status,
                    value: yield* Effect.tryPromise(() => response.json()),
                };
            }),
        expect: ({ status }) => Effect.succeed(status === 401),
        observe: () => readProtectedState(),
        replay: {
            command: "pnpm test:db",
            file: "src/protected.db.test.ts",
            test: "refuses anonymous callers",
        },
    });
```

For each row, the probe reads `observe()`, sends `request(row)`, checks `expect(response, row)`, and reads `observe()` again. A row fails when the request errors, `expect` returns false or fails, or the two snapshots differ. Use `status: null` for a DB operation. Snapshots must support `structuredClone` and compare with Node's strict deep equality.

- `credentialCategory` is `absent`, `wrong`, `expired`, `other-actor`, `other-tenant` or `none`. `name` is a static label up to 128 characters. `payloadCategory` is a lowercase slug up to 64 characters.
- Mark input-boundary rows `generated: true` and pass `payloads: { arbitrary, seed?, count?, maxBytes? }`. Each such row expands into `count` sampled payloads (default 8, at most 32). Defaults: seed 4242, maxBytes 16,384 (at most 262,144). A probe expands to at most 64 rows.
- `timeoutMs` (default 10,000, at most 30,000) bounds the whole probe and interrupts the active row.

Labels, row counts and payload sizes are checked before the first request; a violation fails with `ProbeConfigurationError`. A failed probe fails with `ProbeFailed`, listing each failed row with its reason (`refusal`, `state`, `refusal-and-state`, `request`, `observe`, `expect` or `timeout`) and a replay command with the seed.

Mint real expired credentials rather than editing tokens. For `other-actor` and `other-tenant`, change only the credential and keep the payload valid. Observe business state, not audit rows, counters or lockout writes the refusal is meant to make.

## Replay checks

```ts
yield *
    checkReplay({
        prepare: () => prepareOperation(),
        execute: (operation) => executeOperation(operation),
        observe: () => readProtectedState(),
    });
```

`checkReplay` prepares once, executes, observes, executes the same operation again, and observes again. Different snapshots fail with `ReplayChangedState`. The product's callbacks arm any one-shot fake failure and handle expected errors.
