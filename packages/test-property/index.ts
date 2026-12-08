import { Config, ConfigProvider, Data, Effect, Option } from "effect";
import fc from "fast-check";

import { runFastCheck } from "./fast-check.ts";
import { replayInvocation, replayPath, type ReplayTarget } from "./replay.ts";

export { fc };

export type PropertyOptions<
    T,
    ResetError = never,
    PredicateServices = never,
    ResetServices = never,
    PredicateError = never,
> = {
    arbitrary: fc.Arbitrary<T>;
    predicate: (
        value: T,
    ) => Effect.Effect<boolean | void, PredicateError, PredicateServices>;
    beforeEachRun?: () => Effect.Effect<void, ResetError, ResetServices>;
    seed?: number;
    path?: string;
    numRuns?: number;
    timeoutMs?: number;
    maxExecutions?: number;
    replay: ReplayTarget;
};
const replayEnvironment = Config.all({
    seed: Config.option(Config.String("TEST_PROPERTY_SEED")),
    runs: Config.option(Config.String("TEST_PROPERTY_RUNS")),
    path: Config.option(Config.String("TEST_PROPERTY_PATH")),
});

function integer(value: number, name: string, min: number, max: number): number {
    if (!Number.isSafeInteger(value) || value < min || value > max)
        throw new Error(`${name} must be an integer from ${min} to ${max}`);
    return value;
}
function counterexample(value: unknown): string {
    const serialized = fc.stringify(value);
    return serialized.length <= 8192
        ? serialized
        : `${serialized.slice(0, 8178)}… [truncated]`;
}
class PropertyConfigurationError extends Data.TaggedError(
    "PropertyConfigurationError",
)<{
    message: string;
    cause: unknown;
}> {}

class PropertyFailed extends Data.TaggedError("PropertyFailed")<{
    message: string;
    cause: unknown;
}> {}

/** One runner case, with serial executions and a reset before each generated or shrink candidate. */
export function checkProperty<
    T,
    ResetError = never,
    PredicateServices = never,
    ResetServices = never,
    PredicateError = never,
>(
    options: PropertyOptions<
        T,
        ResetError,
        PredicateServices,
        ResetServices,
        PredicateError
    >,
) {
    return Effect.gen(function* () {
        const env = yield* replayEnvironment.parse(
            ConfigProvider.fromEnv({ preserveEmptyStrings: true }),
        );
        const bounds = yield* Effect.try({
            try: () => {
                const invocation = replayInvocation(options.replay);
                const seed = integer(
                    Number(
                        Option.getOrUndefined(env.seed) ?? options.seed ?? 4242,
                    ),
                    "seed",
                    -2147483648,
                    2147483647,
                );
                const numRuns = integer(
                    Number(
                        Option.getOrUndefined(env.runs) ?? options.numRuns ?? 100,
                    ),
                    "numRuns",
                    1,
                    10000,
                );
                const timeoutMs = integer(
                    options.timeoutMs ?? 5000,
                    "timeoutMs",
                    1,
                    60000,
                );
                const maxExecutions = integer(
                    options.maxExecutions ?? 10000,
                    "maxExecutions",
                    1,
                    100000,
                );
                const path = Option.getOrUndefined(env.path) ?? options.path;
                return {
                    seed,
                    numRuns,
                    timeoutMs,
                    maxExecutions,
                    path,
                    invocation,
                };
            },
            catch: (cause) =>
                new PropertyConfigurationError({
                    message:
                        cause instanceof Error
                            ? cause.message
                            : "Invalid property configuration",
                    cause,
                }),
        });
        const details = yield* runFastCheck(
            options.arbitrary,
            options.beforeEachRun ?? (() => Effect.void),
            options.predicate,
            bounds,
        );
        if (details.failed) {
            const replay = `TEST_PROPERTY_SEED=${details.seed} ${replayPath(details.counterexamplePath)} TEST_PROPERTY_RUNS=${bounds.numRuns} ${bounds.invocation}`;
            return yield* new PropertyFailed({
                message: `Property failed with seed ${details.seed}. Counterexample: ${counterexample(details.counterexample)}. Replay: ${replay}`,
                cause: details.errorInstance,
            });
        }
    });
}
