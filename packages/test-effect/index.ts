import { type Context, Effect, Layer } from "effect";

export function deterministicTestLayer<C, I>(input: {
    clockTag: Context.Key<C, { now: Effect.Effect<Date> }>;
    idTag: Context.Key<I, { newId: Effect.Effect<string> }>;
    now: Date;
    ids: readonly string[];
    fallbackIdPrefix?: string;
}): Layer.Layer<C | I> {
    return Layer.mergeAll(
        Layer.succeed(input.clockTag, { now: Effect.succeed(input.now) }),
        Layer.effect(
            input.idTag,
            Effect.sync(() => {
                let index = 0;
                return {
                    newId: Effect.sync(
                        () =>
                            input.ids[index++] ??
                            `${input.fallbackIdPrefix ?? "test-extra"}-${index}`,
                    ),
                };
            }),
        ),
    );
}

export function assertTestMode(isTest: boolean): void {
    if (!isTest) throw new Error("Test helpers can only run when NODE_ENV=test");
}
