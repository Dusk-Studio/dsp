# Effect test helpers

Add `@dusk/test-effect` as a `workspace:*` development dependency after [mounting the shared packages](../../README.md). Use Effect and `@effect/vitest` 4.1.5 with Vitest 5.1.1 and Vite 8.

## Product wiring

Use product services with `now: Effect<Date>` and `newId: Effect<string>`. Compose their deterministic layer with the product services each operation needs.

```ts
import { expect, it } from "@effect/vitest";
import { deterministicTestLayer } from "@dusk/test-effect";
import { Effect } from "effect";

const deterministic = deterministicTestLayer({
    clockTag: AppClock,
    idTag: IdGenerator,
    now: new Date("2026-01-02T03:04:05Z"),
    ids: ["fixed-id"],
});

it.layer(deterministic, { buildPerTest: true })("id generation", (it) => {
    it.effect("uses the fixed id", () =>
        Effect.gen(function* () {
            const ids = yield* IdGenerator;
            expect(yield* ids.newId).toBe("fixed-id");
        }),
    );
});
```

Each layer build starts a fresh id sequence. `buildPerTest: true` gives each case its own sequence. Once supplied ids run out, the layer returns `test-extra-<index>`. Set `fallbackIdPrefix` to change the prefix.

Use `Effect.result` to assert typed failures and `Effect.exit` to inspect complete outcomes. Use `it.live` for real clocks and OS operations. For a Vitest fixture, call `makeMethods(test.extend(...))` and use the returned methods with its fixture context.

`assertTestMode(isTest)` throws when its argument is false. Pass the product's test-mode setting.
