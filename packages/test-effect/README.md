# Effect test helpers

Add `@dusk/test-effect` as a `workspace:*` development dependency after [mounting the shared packages](../../README.md). Use Effect and `@effect/vitest` 4.1.5 with Vitest 5.1.1 and Vite 8.

## Time and IDs

Product clocks read Effect's `Clock`, so `it.effect`'s `TestClock` moves them. `setInstant(date)` puts the clock at a fixed instant; `TestClock.adjust` advances it from there. Coordinate on events (a `Deferred`, a queue item, a persisted row) and move the clock only to exercise time.

`deterministicIds({ idTag, ids, prefix })` provides a product ID service that returns `ids` in order, then `<prefix>-<n>`. Each layer build starts a fresh sequence, so use `buildPerTest: true` when the sequence is part of the test's contract.

```ts
import { assert, layer } from "@effect/vitest";
import { deterministicIds, setInstant } from "@dusk/test-effect";
import { Effect } from "effect";

layer(deterministicIds({ idTag: Ids, prefix: "doc" }), { buildPerTest: true })(
    "drafts",
    (it) => {
        it.effect("stamps the draft", () =>
            Effect.gen(function* () {
                yield* setInstant("2026-01-02T03:04:05Z");
                const draft = yield* createDraft();
                assert.strictEqual(draft.id, "doc-1");
            }),
        );
    },
);
```

`assertTestMode(isTest)` throws when its argument is false. Pass the product's test-mode setting.

## Faults

`Faults` is the one hook every external call passes through. A product writes one adapter per external service that wraps each method with `faults.at(point)(call, failure)`. `failure` receives the fault, so a database adapter can return the matching typed SQL error.

| Fault         | What the caller sees                                |
| ------------- | --------------------------------------------------- |
| `fail-before` | `failure`; the call never ran                       |
| `lose-reply`  | `failure` after the call ran and its effects landed |
| `delay`       | the call, after `by` on the test clock              |
| `interrupt`   | the calling fiber is interrupted before the call    |

- `recordFaults` records every point and injects nothing. Run a command once under it to get its points.
- `faultCells(recorded, faults, maxNth = 2)` expands those points into cells: each distinct point, each call number up to `maxNth` the clean run reached, and each fault. A new external call adds rows without editing the matrix.
- `injectFault(cell)` records and injects the cell's fault on that call.
- `databaseFaults` is the database menu: `fail-before` for each typed SQL reason (deadlock, serialization, lock timeout, connection), `lose-reply` with a connection error, and `interrupt`. `sqlFault(reason, operation)` builds the matching `SqlError`. `externalFaults` is the menu for other services.
- `faultCellName(cell)` labels a cell for `it.effect.each`.

The matrix invariant belongs to the product: after a faulted run, state is untouched or fully committed, and a retry with the same idempotency key converges to the clean run's state.
