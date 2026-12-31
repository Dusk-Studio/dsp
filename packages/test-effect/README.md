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

## Replay an external service

Keep the product's parser, workflow, storage and consumer running. Replay at the transport boundary. The product owns the recordings, protocol checks and driver. Strip credentials and private data before saving fixtures.

`yield* decodeReplayNdjson(text)` reads one `transcript_start` header followed by entries in wire order. Blank lines are ignored. `ReplayDecodeError.lineNumber` counts physical lines from one, including blanks. The exported Effect schemas are `ReplayTranscriptHeader`, `ReplayEntry` and `ReplayTranscript`.

```ndjson
{"type":"transcript_start","provider":"files","protocol":"stdio","version":"1","scenario":"read"}
{"type":"expect_outbound","frame":{"cwd":"<workspace>","method":"read"}}
{"type":"emit_inbound","frame":{"chunk":"hello"}}
{"type":"emit_inbound","label":"end","frame":{"done":true}}
{"type":"runtime_exit","status":"success"}
```

Header fields are nonempty trimmed strings. An optional `metadata` object can hold product details. Both frame entries take a JSON value and an optional label. Inbound entries may also specify a nonnegative integer `afterMs` for the driver. Exit status is `success`, `error` or `cancelled`, with optional JSON `error` details. Unknown fields fail decoding so a mistyped label cannot silently skip a gate.

`materializeReplayTranscriptWorkspace(transcript, directory)` returns a new transcript with each exact `"<workspace>"` value in outbound frames replaced, including values nested in arrays and objects. Embedded text, inbound frames and metadata stay intact.

### Interrupt a stream at a known frame

Call `yield* gate.beforeEmit(entry.label)` directly before the driver delivers each inbound frame. Unselected frames pass through. Each selected label pauses until its first release. Duplicate labels in the gate configuration die immediately.

```ts
import { assert, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { decodeReplayNdjson, makeReplayGate } from "@dusk/test-effect";

it.effect("keeps the delivered chunk when stopped before the final frame", () =>
    Effect.gen(function* () {
        const transcript = yield* decodeReplayNdjson(recording);
        const gate = yield* makeReplayGate(["end"]);
        const reader = yield* readThroughTransport(transcript, gate).pipe(
            Effect.ensuring(gate.releaseAll),
            Effect.forkChild,
        );
        assert.isTrue(yield* gate.waitForReached("end"));
        yield* waitForStoredChunk("hello");
        yield* Fiber.interrupt(reader);
        assert.deepStrictEqual(yield* readStoredChunks, ["hello"]);
    }),
);
```

For normal completion, call `yield* gate.release("end")` and join the reader. Release returns false for repeated or unknown labels. `gate.releaseAll` opens all gates and resolves outstanding waits for skipped labels with false. This lets a driver that exits early wake its test. `waitForReached` also returns false for unknown labels.

### Catch unexpected calls and inspect spans

Assign `unexpected("storage.remove")` to an unused host method. Calling it returns `Effect.die("Unexpected storage.remove")`, so a new dependency cannot silently succeed. Product host layers own the real operations.

Use a fresh `makeTestTracer()` per test. `trace` enables tracing for the enclosed effect. `query(name)` returns completed spans in start order, including failed and interrupted operations. `assertAttributes` checks the supplied keys on **every** matching span and fails if none completed. Use persisted results for the outcome and spans for work that the result cannot show, such as a write budget.

```ts
it.effect("writes four drafts in two batches", () =>
    Effect.gen(function* () {
        const capture = makeTestTracer();
        yield* saveDrafts.pipe(capture.trace);
        assert.strictEqual(yield* storedDraftCount, 4);
        capture.assertCount("storage.write", 2);
        capture.assertAttributes("storage.write", { table: "drafts" });
        const sizes = capture
            .query("storage.write")
            .map((span) => span.attributes.get("rows"));
        assert.deepStrictEqual(sizes, [3, 1]);
    }),
);
```
