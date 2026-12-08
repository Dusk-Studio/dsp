import { Cause, Data, Effect, Exit, Result, type Scope } from "effect";
import fc from "fast-check";

export class FastCheckError extends Data.TaggedError("FastCheckError")<{
    message: string;
    cause: unknown;
}> {}

const propertySkipLimit = 1;

type Bounds = {
    seed: number;
    path: string | undefined;
    numRuns: number;
    timeoutMs: number;
    maxExecutions: number;
};

export function runFastCheck<
    T,
    E,
    PredicateError,
    ResetServices,
    PredicateServices,
>(
    arbitrary: fc.Arbitrary<T>,
    reset: () => Effect.Effect<void, E, ResetServices>,
    predicate: (
        value: T,
    ) => Effect.Effect<boolean | void, PredicateError, PredicateServices>,
    bounds: Bounds,
) {
    return Effect.gen(function* () {
        const context =
            yield* Effect.context<
                Exclude<ResetServices | PredicateServices, Scope.Scope>
            >();
        return yield* Effect.callback<fc.RunDetails<[T]>, E | FastCheckError>(
            (resume, signal) => {
                const deadline = new AbortController();
                const caseSignal = AbortSignal.any([signal, deadline.signal]);
                let active: Promise<unknown> | undefined;
                let executions = 0;
                let failure: Cause.Cause<E> | undefined;
                const run = async () => {
                    let details: fc.RunDetails<[T]>;
                    try {
                        const property = fc.asyncProperty(
                            arbitrary,
                            async (value) => {
                                if (
                                    caseSignal.aborted ||
                                    executions >= bounds.maxExecutions
                                )
                                    throw new fc.PreconditionFailure(true);
                                const testCase = Effect.scoped(
                                    Effect.gen(function* () {
                                        yield* reset();
                                        executions++;
                                        return yield* Effect.result(
                                            Effect.suspend(() =>
                                                predicate(value),
                                            ),
                                        );
                                    }),
                                );
                                const running = Effect.runPromiseExitWith(
                                    context,
                                )(testCase, {
                                    signal: caseSignal,
                                });
                                active = running;
                                const exit = await running;
                                active = undefined;
                                if (Exit.isSuccess(exit)) {
                                    if (Result.isFailure(exit.value))
                                        throw exit.value.failure;
                                    return exit.value.success;
                                }
                                // Intentional fast-check preconditions still skip and consume the skip budget.
                                const cause = Cause.squash(exit.cause);
                                if (fc.PreconditionFailure.isFailure(cause))
                                    throw cause;
                                if (
                                    !caseSignal.aborted ||
                                    !Cause.hasInterruptsOnly(exit.cause)
                                )
                                    failure = exit.cause;
                                throw new fc.PreconditionFailure(true);
                            },
                        );
                        details = await fc.check(property, {
                            seed: bounds.seed,
                            numRuns: bounds.numRuns,
                            ...(bounds.path === undefined
                                ? {}
                                : { path: bounds.path }),
                            interruptAfterTimeLimit: bounds.timeoutMs,
                            markInterruptAsFailure: true,
                            maxSkipsPerRun: propertySkipLimit,
                        });
                    } catch (cause) {
                        return Effect.fail(
                            new FastCheckError({
                                message: "fast-check execution failed",
                                cause,
                            }),
                        );
                    } finally {
                        // Fast-check can settle its deadline before the active case returns.
                        deadline.abort();
                        await active;
                    }
                    return failure
                        ? Effect.failCause(failure)
                        : Effect.succeed(details);
                };
                const pending = run();
                void pending.then(resume);
                // The callback's signal interrupts the current case. Drain fast-check before releasing the caller.
                return Effect.promise(() => pending).pipe(Effect.asVoid);
            },
        );
    });
}

export function samplePayloads<T>(
    arbitrary: fc.Arbitrary<T>,
    seed: number,
    count: number,
) {
    return fc.sample(arbitrary, { seed, numRuns: count });
}
