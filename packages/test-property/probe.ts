import { isDeepStrictEqual } from "node:util";

import {
    Cause,
    Config,
    ConfigProvider,
    Data,
    Effect,
    Exit,
    Option,
    Result,
    Schema,
} from "effect";
import type fc from "fast-check";

import { samplePayloads } from "./fast-check.ts";
import { replayInvocation, type ReplayTarget } from "./replay.ts";

const probeLabel = Schema.Struct({
    name: Schema.String.check(Schema.isMinLength(1)).check(
        Schema.isMaxCodePoints(128),
    ),
    credentialCategory: Schema.Literals([
        "absent",
        "wrong",
        "expired",
        "other-actor",
        "other-tenant",
        "none",
    ]),
    payloadCategory: Schema.String.check(
        Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/),
    ),
});
type Label = typeof probeLabel.Type;

export type ProbeCase<T> = Label &
    ({ payload: T; generated?: never } | { generated: true; payload?: never });
export type ProbeRow<T, C extends ProbeCase<T> = ProbeCase<T>> = {
    case: C;
    payload: T;
    payloadIndex: number;
};
export type ProbeResponse<T> = { status: number | null; value: T };
export type ProbeOptions<
    T,
    R,
    S,
    C extends ProbeCase<T> = ProbeCase<T>,
    RequestServices = never,
    ExpectServices = never,
    ObserveServices = never,
    RequestError = never,
    ExpectError = never,
    ObserveError = never,
> = {
    cases: readonly (ProbeCase<T> & C)[];
    payloads?: {
        arbitrary: fc.Arbitrary<T>;
        seed?: number;
        count?: number;
        maxBytes?: number;
    };
    timeoutMs?: number;
    request: (
        row: ProbeRow<T, C>,
    ) => Effect.Effect<ProbeResponse<R>, RequestError, RequestServices>;
    expect: (
        response: ProbeResponse<R>,
        row: ProbeRow<T, C>,
    ) => Effect.Effect<boolean | void, ExpectError, ExpectServices>;
    observe: (
        row: ProbeRow<T, C>,
    ) => Effect.Effect<S, ObserveError, ObserveServices>;
    replay: ReplayTarget;
};

class ProbeConfigurationError extends Data.TaggedError(
    "ProbeConfigurationError",
)<{
    message: string;
    cause: unknown;
}> {}

class ProbeSnapshotError extends Data.TaggedError("ProbeSnapshotError")<{
    cause: unknown;
}> {}

class ProbeFailed extends Data.TaggedError("ProbeFailed")<{
    message: string;
}> {}

class ReplayChangedState extends Data.TaggedError("ReplayChangedState")<{
    message: string;
}> {}

function bounded(value: number, name: string, min: number, max: number): number {
    if (!Number.isSafeInteger(value) || value < min || value > max)
        throw new Error(
            `${name} budget must be an integer from ${min} to ${max}`,
        );
    return value;
}
function planProbe<T, C extends ProbeCase<T>>(
    options: Pick<
        ProbeOptions<T, unknown, unknown, C>,
        "cases" | "payloads" | "timeoutMs" | "replay"
    >,
    seedOverride: string | undefined,
) {
    const seed = bounded(
        Number(seedOverride ?? options.payloads?.seed ?? 4242),
        "seed",
        -2147483648,
        2147483647,
    );
    const count = bounded(options.payloads?.count ?? 8, "count", 1, 32);
    const maxBytes = bounded(
        options.payloads?.maxBytes ?? 16384,
        "maxBytes",
        1,
        262144,
    );
    const timeoutMs = bounded(options.timeoutMs ?? 10000, "timeoutMs", 1, 30000);
    const expandedCount = options.cases.reduce(
        (sum, row) => sum + (row.generated ? count : 1),
        0,
    );
    bounded(expandedCount, "rows", 1, 64);
    let generated: T[] = [];
    if (options.cases.some((row) => row.generated)) {
        if (!options.payloads) throw new Error("Generated rows require payloads");
        generated = samplePayloads(options.payloads.arbitrary, seed, count);
    }
    const rows: ProbeRow<T, C>[] = options.cases.flatMap<ProbeRow<T, C>>((row) =>
        row.generated
            ? generated.map((payload, payloadIndex) => ({
                  case: row,
                  payload,
                  payloadIndex,
              }))
            : [{ case: row, payload: row.payload, payloadIndex: 0 }],
    );
    for (const row of rows) {
        Schema.decodeUnknownSync(probeLabel)(row.case);
        const encoded: string | undefined = JSON.stringify(row.payload);
        if (encoded === undefined || Buffer.byteLength(encoded) > maxBytes)
            throw new Error(
                "Encoded payload exceeds maxBytes budget or is not JSON encodable",
            );
    }
    return {
        seed,
        timeoutMs,
        rows,
        invocation: replayInvocation(options.replay),
    };
}

function runRow<T, R, S, C extends ProbeCase<T>, Services, E>(
    options: Pick<
        ProbeOptions<T, R, S, C, Services, Services, Services, E, E, E>,
        "request" | "observe" | "expect"
    >,
    row: ProbeRow<T, C>,
) {
    return Effect.scoped(
        Effect.gen(function* () {
            const observe = Effect.suspend(() => options.observe(row));
            const before = yield* Effect.result(
                observe.pipe(
                    Effect.flatMap((snapshot) =>
                        Effect.try({
                            try: () => structuredClone(snapshot),
                            catch: (cause) => new ProbeSnapshotError({ cause }),
                        }),
                    ),
                ),
            );
            if (Result.isFailure(before)) return "observe";

            const response = yield* Effect.result(
                Effect.suspend(() => options.request(row)),
            );
            const matched = Result.isSuccess(response)
                ? yield* Effect.result(
                      Effect.suspend(() => options.expect(response.success, row)),
                  )
                : undefined;

            const after = yield* Effect.result(observe);
            if (Result.isFailure(after)) return "observe";
            if (matched === undefined) return "request";
            if (Result.isFailure(matched)) return "expect";

            const unchanged = isDeepStrictEqual(before.success, after.success);
            if (matched.success === false)
                return unchanged ? "refusal" : "refusal-and-state";
            if (!unchanged) return "state";
        }),
    );
}

/** Run rows serially and report the labels of failed rows. */
export function probe<
    T,
    R,
    S,
    C extends ProbeCase<T> = ProbeCase<T>,
    RequestServices = never,
    ExpectServices = never,
    ObserveServices = never,
    RequestError = never,
    ExpectError = never,
    ObserveError = never,
>(
    options: ProbeOptions<
        T,
        R,
        S,
        C,
        RequestServices,
        ExpectServices,
        ObserveServices,
        RequestError,
        ExpectError,
        ObserveError
    >,
) {
    return Effect.gen(function* () {
        const seedOverride = yield* Config.option(
            Config.String("TEST_PROPERTY_SEED"),
        ).parse(ConfigProvider.fromEnv({ preserveEmptyStrings: true }));
        const { seed, timeoutMs, rows, invocation } = yield* Effect.try({
            try: () => planProbe(options, Option.getOrUndefined(seedOverride)),
            catch: (cause) =>
                new ProbeConfigurationError({
                    message:
                        cause instanceof Error
                            ? cause.message
                            : "Invalid probe configuration",
                    cause,
                }),
        });
        const failures: string[] = [];
        const describeRow = (row: ProbeRow<T, C>) =>
            `${row.case.name} (${row.case.credentialCategory}/${row.case.payloadCategory}, payload ${row.payloadIndex})`;
        let activeRow: ProbeRow<T, C> | undefined;
        let cleanupCause = Cause.empty;
        const completed = yield* Effect.gen(function* () {
            for (const row of rows) {
                activeRow = row;
                const reason = yield* runRow<
                    T,
                    R,
                    S,
                    C,
                    RequestServices | ExpectServices | ObserveServices,
                    RequestError | ExpectError | ObserveError
                >(options, row);
                if (reason !== undefined)
                    failures.push(`${describeRow(row)} [${reason}]`);
                activeRow = undefined;
            }
        }).pipe(
            Effect.onExit((exit) =>
                Effect.sync(() => {
                    if (Exit.isFailure(exit))
                        cleanupCause = Cause.fromReasons(
                            exit.cause.reasons.filter(Cause.isDieReason),
                        );
                }),
            ),
            Effect.timeoutOption(timeoutMs),
        );
        if (Option.isNone(completed))
            failures.push(
                activeRow === undefined
                    ? "timeout before completing rows"
                    : `${describeRow(activeRow)} [timeout]`,
            );
        if (failures.length) {
            const error = new ProbeFailed({
                message: `Probe failed with seed ${seed}. Counterexample: ${failures.join(", ")}. Replay: TEST_PROPERTY_SEED=${seed} ${invocation}`,
            });
            return yield* Effect.failCause(
                Cause.combine(Cause.fail(error), cleanupCause),
            );
        }
    });
}

/** Product callbacks own one-shot fault arming and expected-error handling. */
export function checkReplay<
    T,
    S,
    PrepareError,
    ExecuteError,
    ObserveError,
    PrepareServices,
    ExecuteServices,
    ObserveServices,
>(options: {
    prepare: () => Effect.Effect<T, PrepareError, PrepareServices>;
    execute: (
        operation: T,
    ) => Effect.Effect<unknown, ExecuteError, ExecuteServices>;
    observe: () => Effect.Effect<S, ObserveError, ObserveServices>;
}) {
    return Effect.scoped(
        Effect.gen(function* () {
            const operation = yield* options.prepare();
            yield* options.execute(operation);
            const first = structuredClone(yield* options.observe());
            yield* options.execute(operation);
            if (!isDeepStrictEqual(first, yield* options.observe()))
                return yield* new ReplayChangedState({
                    message: "Replay changed protected state",
                });
        }),
    );
}
