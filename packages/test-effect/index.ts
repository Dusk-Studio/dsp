import { type Context, DateTime, Effect, Layer, Ref } from "effect";
import { TestClock } from "effect/testing";

export * from "./faults.ts";
export * from "./replay.ts";
export * from "./trace.ts";

export const unexpected = (operation: string) => () =>
    Effect.die(`Unexpected ${operation}`);

/**
 * A product ID service that hands out `ids` in order, then `<prefix>-<n>`.
 * Each layer build starts a fresh sequence; use `buildPerTest: true` when the
 * sequence is part of the test's contract.
 */
export function deterministicIds<I>(input: {
    readonly idTag: Context.Key<I, { readonly newId: Effect.Effect<string> }>;
    readonly ids?: ReadonlyArray<string> | undefined;
    readonly prefix?: string | undefined;
}): Layer.Layer<I> {
    return Layer.effect(
        input.idTag,
        Effect.gen(function* () {
            const index = yield* Ref.make(0);
            return {
                newId: Ref.getAndUpdate(index, (current) => current + 1).pipe(
                    Effect.map(
                        (current) =>
                            input.ids?.[current] ??
                            `${input.prefix ?? "id"}-${current + 1}`,
                    ),
                ),
            };
        }),
    );
}

/**
 * Moves the test clock to an instant. Product clocks read Effect's `Clock`, so
 * this moves them too; `TestClock.adjust` then advances time from there.
 */
export const setInstant = (instant: Date | string): Effect.Effect<void> =>
    TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(instant)));

export function assertTestMode(isTest: boolean): void {
    if (!isTest) throw new Error("Test helpers can only run when NODE_ENV=test");
}
