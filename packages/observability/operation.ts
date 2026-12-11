import {
    Cause,
    Clock,
    Context,
    Duration,
    Effect,
    Exit,
    Metric,
    Ref,
    type Tracer,
} from "effect";

export type AttributeValue = string | number | boolean;
export type Attributes = Readonly<Record<string, AttributeValue>>;

/**
 * Per-operation state the boundary owns. Child methods add approved counts and
 * categories to the summary; the boundary reads it once, at completion.
 */
export class OperationContext extends Context.Service<
    OperationContext,
    {
        readonly name: string;
        readonly flowId: string;
        /**
         * Merges fields into the completion summary. Reserved keys (identity and
         * outcome fields) are ignored and counted, never overwritten.
         */
        readonly annotate: (fields: Attributes) => Effect.Effect<void>;
        /** Adds to numeric summary fields, so concurrent children can count. */
        readonly increment: (field: string, by?: number) => Effect.Effect<void>;
        readonly summary: Effect.Effect<Attributes>;
    }
>()("dusk/OperationContext") {}

/** What the product decides about one finished operation. */
export type OperationCompletion = {
    readonly outcome: string;
    readonly failureKind: string;
    readonly errorCode?: string | undefined;
    readonly attributes?: Attributes | undefined;
};

export type OperationMetrics = {
    readonly duration: Metric.Metric<Duration.Duration, unknown>;
    readonly completions: Metric.Metric<number, unknown>;
    readonly failures: Metric.Metric<number, unknown>;
};

/** Registered metric names; the product owns them. */
export function makeOperationMetrics(names: {
    readonly duration: string;
    readonly completions: string;
    readonly failures: string;
}): OperationMetrics {
    return {
        duration: Metric.timer(names.duration, {
            description: "Operation duration by operation, boundary and outcome",
        }),
        completions: Metric.counter(names.completions, {
            description:
                "Operation completions by operation, boundary and outcome",
            incremental: true,
        }),
        failures: Metric.counter(names.failures, {
            description:
                "Operation failures by operation, boundary, kind and error code",
            incremental: true,
        }),
    };
}

/** The product's half of the completion contract. */
export type CompletionPolicy = {
    /** Log record name, e.g. `valhalla.operation.completed`. */
    readonly event: string;
    readonly classify: (exit: Exit.Exit<unknown, unknown>) => OperationCompletion;
    readonly metrics?: OperationMetrics | undefined;
    /** Product-owned common metric labels. Keys and values are bounded tokens. */
    readonly metricLabels?:
        | ((
              descriptor: OperationDescriptor,
              completion: OperationCompletion,
          ) => Readonly<Record<string, string>>)
        | undefined;
    /** Keys children may not set through `annotate`. */
    readonly reservedKeys?: ReadonlyArray<string> | undefined;
    /** The product's names for the boundary-owned fields. */
    readonly fields?: CompletionFields | undefined;
};

export type OperationDescriptor = {
    /** Registered static name, e.g. `drafting.publish`. Never interpolated. */
    readonly name: string;
    /** Span identity when it differs from the product operation value. */
    readonly spanName?: string | undefined;
    readonly boundary: string;
    readonly flowId: string;
    /** Identity and entity references the product approved for this event. */
    readonly attributes?: Attributes | undefined;
};

/** Attribute names of the fields the boundary owns on every completion. */
export type CompletionFields = {
    readonly name: string;
    readonly boundary: string;
    readonly outcome: string;
    readonly failureKind: string;
    readonly errorCode: string;
    readonly durationMs: string;
    readonly flowId: string;
    readonly rejectedFields: string;
};

export const defaultCompletionFields: CompletionFields = {
    name: "operation.name",
    boundary: "operation.boundary",
    outcome: "operation.outcome",
    failureKind: "operation.failure_kind",
    errorCode: "operation.error_code",
    durationMs: "operation.duration_ms",
    flowId: "flow.id",
    rejectedFields: "summary.rejected_fields",
};

const boundedLabel = /^[A-Za-z0-9_.:-]{1,64}$/;

/** Metric labels accept only bounded tokens; anything else collapses. */
export function metricLabel(value: string | undefined): string {
    if (value === undefined || value === "") return "none";
    return boundedLabel.test(value) ? value : "other";
}

const makeContext = (
    descriptor: OperationDescriptor,
    reserved: ReadonlySet<string>,
    completionFields: CompletionFields,
): Effect.Effect<OperationContext["Service"]> =>
    Effect.gen(function* () {
        const fields = yield* Ref.make<Record<string, AttributeValue>>({});
        const rejected = yield* Ref.make(0);
        return OperationContext.of({
            name: descriptor.name,
            flowId: descriptor.flowId,
            annotate: (input) =>
                Effect.gen(function* () {
                    let refused = 0;
                    const accepted: Record<string, AttributeValue> = {};
                    for (const [key, value] of Object.entries(input)) {
                        if (reserved.has(key)) refused += 1;
                        else accepted[key] = value;
                    }
                    if (refused > 0)
                        yield* Ref.update(rejected, (count) => count + refused);
                    yield* Ref.update(fields, (current) => ({
                        ...current,
                        ...accepted,
                    }));
                }),
            increment: (field, by = 1) =>
                reserved.has(field)
                    ? Ref.update(rejected, (count) => count + 1)
                    : Ref.update(fields, (current) => {
                          const previous = current[field];
                          return {
                              ...current,
                              [field]:
                                  (typeof previous === "number" ? previous : 0) +
                                  by,
                          };
                      }),
            summary: Effect.gen(function* () {
                const summary = yield* Ref.get(fields);
                const refusedCount = yield* Ref.get(rejected);
                return refusedCount > 0
                    ? {
                          ...summary,
                          [completionFields.rejectedFields]: refusedCount,
                      }
                    : summary;
            }),
        });
    });

function logAt(outcome: OperationCompletion, event: string) {
    if (
        outcome.outcome === "success" ||
        outcome.outcome === "expected_failure" ||
        outcome.failureKind === "expected"
    )
        return Effect.logInfo(event);
    if (outcome.failureKind === "interrupted") return Effect.logWarning(event);
    return Effect.logError(event);
}

function completeOn(
    span: Tracer.Span,
    descriptor: OperationDescriptor,
    policy: CompletionPolicy,
    context: OperationContext["Service"],
    startedAt: bigint,
    exit: Exit.Exit<unknown, unknown>,
) {
    const fields = policy.fields ?? defaultCompletionFields;
    return Effect.gen(function* () {
        const endedAt = yield* Clock.currentTimeNanos;
        const durationMs = Number(endedAt - startedAt) / 1_000_000;
        const completion = policy.classify(exit);
        const summary = yield* context.summary;
        const attributes: Record<string, AttributeValue> = {
            ...summary,
            ...descriptor.attributes,
            ...completion.attributes,
            [fields.name]: descriptor.name,
            [fields.boundary]: descriptor.boundary,
            [fields.outcome]: completion.outcome,
            [fields.failureKind]: completion.failureKind,
            [fields.durationMs]: durationMs,
            [fields.flowId]: descriptor.flowId,
        };
        if (completion.errorCode !== undefined)
            attributes[fields.errorCode] = completion.errorCode;
        for (const [key, value] of Object.entries(attributes))
            span.attribute(key, value);

        yield* logAt(completion, policy.event).pipe(
            Effect.annotateLogs(attributes),
        );

        if (policy.metrics) {
            const labels = policy.metricLabels
                ? Object.fromEntries(
                      Object.entries(policy.metricLabels(descriptor, completion))
                          .filter(([key]) => boundedLabel.test(key))
                          .slice(0, 16)
                          .map(([key, value]) => [key, metricLabel(value)]),
                  )
                : {
                      operation: metricLabel(descriptor.name),
                      boundary: metricLabel(descriptor.boundary),
                      outcome: metricLabel(completion.outcome),
                  };
            yield* Metric.update(
                Metric.withAttributes(policy.metrics.duration, labels),
                Duration.millis(durationMs),
            );
            yield* Metric.update(
                Metric.withAttributes(policy.metrics.completions, labels),
                1,
            );
            if (Exit.isFailure(exit))
                yield* Metric.update(
                    Metric.withAttributes(policy.metrics.failures, {
                        ...labels,
                        failure_kind: metricLabel(completion.failureKind),
                        error_code: metricLabel(completion.errorCode),
                    }),
                    1,
                );
        }
    });
}

/**
 * Runs one boundary operation: a root span, an operation context, and exactly
 * one completion event for success, typed failure, defect and interruption.
 * The completion runs in an uninterruptible finalizer, so interruption cannot
 * skip it, and elapsed time comes from Effect's clock.
 */
export const observeOperation =
    (descriptor: OperationDescriptor, policy: CompletionPolicy) =>
    <A, E, R>(
        effect: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E, Exclude<R, OperationContext>> => {
        const fields = policy.fields ?? defaultCompletionFields;
        return Effect.gen(function* () {
            const span = yield* Effect.currentSpan.pipe(Effect.orDie);
            const reserved = new Set([
                ...Object.values(fields),
                ...(policy.reservedKeys ?? []),
            ]);
            const context = yield* makeContext(descriptor, reserved, fields);
            const startedAt = yield* Clock.currentTimeNanos;
            return yield* effect.pipe(
                Effect.provideService(OperationContext, context),
                Effect.onExit((exit) =>
                    completeOn(
                        span,
                        descriptor,
                        policy,
                        context,
                        startedAt,
                        exit,
                    ),
                ),
            );
        }).pipe(
            Effect.withSpan(descriptor.spanName ?? descriptor.name, {
                attributes: {
                    [fields.boundary]: descriptor.boundary,
                    [fields.flowId]: descriptor.flowId,
                },
            }),
        );
    };

/** True when the exit ended only through interruption. */
export function interruptedOnly(exit: Exit.Exit<unknown, unknown>): boolean {
    return Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause);
}
