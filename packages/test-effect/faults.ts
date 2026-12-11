import { Context, Duration, Effect, Layer, Ref } from "effect";
import * as SqlError from "effect/sql/SqlError";

/** Database failures the matrix injects, as Effect's typed SQL reasons. */
export type SqlFaultReason =
    | "deadlock"
    | "serialization"
    | "lock-timeout"
    | "connection";

export type Fault =
    /** The call never runs; the caller sees `failure`. */
    | {
          readonly kind: "fail-before";
          readonly reason?: SqlFaultReason | undefined;
      }
    /** The call runs and commits its effects, then the caller sees `failure`. */
    | {
          readonly kind: "lose-reply";
          readonly reason?: SqlFaultReason | undefined;
      }
    /** The call runs after `by`. Drive it with `TestClock.adjust`. */
    | { readonly kind: "delay"; readonly by: Duration.Input }
    /** The calling fiber is interrupted before the call runs. */
    | { readonly kind: "interrupt" };

/** One matrix cell: inject `fault` on the `nth` call (1-based) at `point`. */
export type FaultCell = {
    readonly point: string;
    readonly nth: number;
    readonly fault: Fault;
};

/**
 * The hook every external call passes through. A product writes one small
 * adapter per external service that wraps each method with `at(point)`.
 */
export class Faults extends Context.Service<
    Faults,
    {
        readonly at: (
            point: string,
        ) => <A, E, R>(
            call: Effect.Effect<A, E, R>,
            failure: (fault: Fault) => E,
        ) => Effect.Effect<A, E, R>;
        /** Points hit so far, in call order. */
        readonly recorded: Effect.Effect<ReadonlyArray<string>>;
        /** True once the cell's fault has fired. */
        readonly fired: Effect.Effect<boolean>;
    }
>()("dusk/Faults") {}

const make = (cell: FaultCell | undefined) =>
    Effect.gen(function* () {
        const hits = yield* Ref.make<ReadonlyArray<string>>([]);
        const fired = yield* Ref.make(false);
        return Faults.of({
            at:
                (point) =>
                <A, E, R>(
                    call: Effect.Effect<A, E, R>,
                    failure: (fault: Fault) => E,
                ) =>
                    Effect.gen(function* () {
                        const seen = yield* Ref.modify(hits, (all) => {
                            const next = [...all, point];
                            return [
                                next.filter((hit) => hit === point).length,
                                next,
                            ] as const;
                        });
                        if (
                            cell === undefined ||
                            cell.point !== point ||
                            cell.nth !== seen
                        )
                            return yield* call;
                        yield* Ref.set(fired, true);
                        const fault = cell.fault;
                        switch (fault.kind) {
                            case "fail-before":
                                return yield* Effect.fail(failure(fault));
                            case "lose-reply": {
                                yield* call;
                                return yield* Effect.fail(failure(fault));
                            }
                            case "delay":
                                return yield* Effect.sleep(fault.by).pipe(
                                    Effect.andThen(call),
                                );
                            case "interrupt":
                                return yield* Effect.interrupt;
                        }
                    }),
            recorded: Ref.get(hits),
            fired: Ref.get(fired),
        });
    });

/** Records every point and injects nothing: the clean run that defines the matrix. */
export const recordFaults: Layer.Layer<Faults> = Layer.effect(
    Faults,
    make(undefined),
);

/** Records every point and injects `cell`'s fault on its call. */
export const injectFault = (cell: FaultCell): Layer.Layer<Faults> =>
    Layer.effect(Faults, make(cell));

/**
 * Expands a clean run's recorded points into cells: every distinct point, call
 * numbers up to `maxNth` that the clean run actually reached, every fault.
 */
export function faultCells(
    recorded: ReadonlyArray<string>,
    faults: ReadonlyArray<Fault>,
    maxNth = 2,
): ReadonlyArray<FaultCell> {
    const counts = new Map<string, number>();
    for (const point of recorded) counts.set(point, (counts.get(point) ?? 0) + 1);
    const cells: Array<FaultCell> = [];
    for (const [point, count] of counts)
        for (let nth = 1; nth <= Math.min(count, maxNth); nth++)
            for (const fault of faults) cells.push({ point, nth, fault });
    return cells;
}

/** A readable label for `it.effect.each` titles. */
export function faultCellName(cell: FaultCell): string {
    const reason =
        "reason" in cell.fault && cell.fault.reason
            ? `:${cell.fault.reason}`
            : "";
    return `${cell.fault.kind}${reason} at ${cell.point}#${cell.nth}`;
}

/** The database menu, built from Effect's typed SQL reasons. */
export function sqlFault(
    reason: SqlFaultReason,
    operation: string,
): SqlError.SqlError {
    const detail = { cause: new Error(`injected ${reason}`), operation };
    switch (reason) {
        case "deadlock":
            return new SqlError.SqlError({
                reason: new SqlError.DeadlockError(detail),
            });
        case "serialization":
            return new SqlError.SqlError({
                reason: new SqlError.SerializationError(detail),
            });
        case "lock-timeout":
            return new SqlError.SqlError({
                reason: new SqlError.LockTimeoutError(detail),
            });
        case "connection":
            return new SqlError.SqlError({
                reason: new SqlError.ConnectionError(detail),
            });
    }
}

export const sqlFaultReasons: ReadonlyArray<SqlFaultReason> = [
    "deadlock",
    "serialization",
    "lock-timeout",
    "connection",
];

/** The default menu for a non-database external. */
export const externalFaults: ReadonlyArray<Fault> = [
    { kind: "fail-before" },
    { kind: "lose-reply" },
    { kind: "interrupt" },
];

/** The default menu for a database transaction point. */
export const databaseFaults: ReadonlyArray<Fault> = [
    ...sqlFaultReasons.map((reason): Fault => ({ kind: "fail-before", reason })),
    { kind: "lose-reply", reason: "connection" },
    { kind: "interrupt" },
];
