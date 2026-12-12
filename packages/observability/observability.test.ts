import { assert, describe, it, layer } from "@effect/vitest";
import { Cause, Data, Deferred, Effect, Exit, Fiber, Logger } from "effect";

import {
    defaultRedactionPolicy,
    extendRedactionPolicy,
    interruptedOnly,
    makeOperationMetrics,
    observeOperation,
    OperationContext,
    isSecretKey,
    redactString,
    safeLogFormat,
    type CompletionPolicy,
} from "./index.ts";
import { TelemetryCapture, telemetryCaptureLayer } from "./testing.ts";

class Refused extends Data.TaggedError("Refused")<{ readonly code: string }> {}

const EVENT = "test.operation.completed";

const policy: CompletionPolicy = {
    event: EVENT,
    metrics: makeOperationMetrics({
        duration: "test.operations.duration",
        completions: "test.operations.completed",
        failures: "test.operations.failures",
    }),
    reservedKeys: ["practice.id"],
    classify: (exit) => {
        if (Exit.isSuccess(exit))
            return { outcome: "success", failureKind: "none" };
        if (interruptedOnly(exit))
            return { outcome: "interrupted", failureKind: "interrupted" };
        const failure = Cause.findErrorOption(exit.cause);
        return failure._tag === "Some" && failure.value instanceof Refused
            ? {
                  outcome: "expected_failure",
                  failureKind: "expected",
                  errorCode: failure.value.code,
              }
            : { outcome: "defect", failureKind: "defect", errorCode: "DEFECT" };
    },
};

const observe = (name: string) =>
    observeOperation(
        {
            name,
            boundary: "remote",
            flowId: "flow-1",
            attributes: { "practice.id": "p1" },
        },
        policy,
    );

const completionsAfter = (event: string) =>
    Effect.gen(function* () {
        const capture = yield* TelemetryCapture;
        yield* capture.flush;
        return yield* capture.completions(event);
    });

describe("credential redaction", () => {
    const canaries = [
        "Bearer abcdefghijklmnop.qrstuvwx",
        "postgresql://valhalla:hunter22@db.internal:5432/app",
        "https://r2.example/obj?X-Amz-Signature=deadbeefcafe&x=1",
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N",
        "re_1234567890abcdefghij",
    ];

    const secrets = [
        "abcdefghijklmnop",
        "hunter22",
        "deadbeefcafe",
        "dozjgNryP4J3",
        "re_1234567890",
    ];
    it.each(
        canaries.map((canary, index) => [canary, secrets[index] ?? ""] as const),
    )("redacts %s inside free text", (canary, secret) => {
        assert.notInclude(
            redactString(defaultRedactionPolicy, `failed: ${canary}`),
            secret,
        );
    });

    it.each(["api_key", "api.key", "api-key", "API.KEY", "apiKey"])(
        "masks the whole value of %s",
        (key) => {
            assert.isTrue(isSecretKey(defaultRedactionPolicy, key));
            assert.equal(
                redactString(defaultRedactionPolicy, `${key}=opaque-secret`),
                `${key}=[REDACTED]`,
            );
        },
    );

    layer(telemetryCaptureLayer(), { buildPerTest: true })(
        "on the wire",
        (it) => {
            it.effect(
                "strips credentials from attributes, failure rendering and log bodies",
                () =>
                    Effect.gen(function* () {
                        yield* Effect.fail(
                            new Error(
                                `connect ${canaries[1]} with ${canaries[0]}`,
                            ),
                        ).pipe(
                            Effect.withSpan("adapter.call", {
                                attributes: {
                                    "http.request.header.authorization":
                                        canaries[0],
                                    "url.full": canaries[2],
                                    "session.token": "opaque-session-value",
                                },
                            }),
                            Effect.exit,
                        );
                        yield* Effect.logError(
                            `provider rejected ${canaries[3]} ${canaries[4]}`,
                        );
                        const capture = yield* TelemetryCapture;
                        yield* capture.flush;
                        const wire = (yield* capture.wire).join("\n");
                        assert.isTrue(wire.length > 0);
                        for (const secret of [
                            "hunter22",
                            "abcdefghijklmnop",
                            "deadbeefcafe",
                            "dozjgNryP4J3",
                            "re_1234567890",
                            "opaque-session-value",
                        ])
                            assert.notInclude(wire, secret);
                        const [span] = yield* capture.spans;
                        assert.strictEqual(
                            span?.attributes["http.request.header.authorization"],
                            "[REDACTED]",
                        );
                        assert.strictEqual(
                            span?.attributes["session.token"],
                            "[REDACTED]",
                        );
                    }),
            );

            it.effect("keeps non-secret content and bounds long strings", () =>
                Effect.gen(function* () {
                    const bounded = extendRedactionPolicy({
                        maxStringLength: 16,
                    });
                    assert.strictEqual(
                        redactString(bounded, "a".repeat(40)),
                        `${"a".repeat(16)}…`,
                    );
                    yield* Effect.void.pipe(
                        Effect.withSpan("plain", {
                            attributes: { "document.kind": "pleading" },
                        }),
                    );
                    const capture = yield* TelemetryCapture;
                    yield* capture.flush;
                    const [span] = yield* capture.spans;
                    assert.strictEqual(
                        span?.attributes["document.kind"],
                        "pleading",
                    );
                }),
            );
        },
    );
});

describe("redaction edge cases", () => {
    it("matches product key patterns with global flags on every call", () => {
        const policy = extendRedactionPolicy({
            secretKeys: [/customCredential/g],
        });
        assert.isTrue(isSecretKey(policy, "customCredential"));
        assert.isTrue(isSecretKey(policy, "customCredential"));
    });

    it.effect("redacts console objects nested past the depth bound", () =>
        Effect.gen(function* () {
            const lines: Array<string> = [];
            let nested: Record<string, unknown> = {
                password: "deep-secret-value",
            };
            for (let depth = 0; depth < 12; depth++) nested = { level: nested };
            const capture = Logger.map(
                safeLogFormat(defaultRedactionPolicy),
                (line) => {
                    lines.push(line);
                },
            );
            yield* Effect.logInfo("event").pipe(
                Effect.annotateLogs({ payload: nested }),
                Effect.provide(
                    Logger.layer([capture], { mergeWithExisting: false }),
                ),
            );
            assert.isTrue(lines.length > 0);
            assert.notInclude(lines.join("\n"), "deep-secret-value");
        }),
    );
});

layer(telemetryCaptureLayer(), { buildPerTest: true })(
    "observeOperation",
    (it) => {
        it.effect(
            "emits one completion on success with the child summary and parents child spans",
            () =>
                Effect.gen(function* () {
                    const child = Effect.fn("Publication.publish")(function* () {
                        const operation = yield* OperationContext;
                        yield* operation.annotate({
                            "model.provider": "scripted",
                            "practice.id": "forged",
                        });
                        yield* Effect.all(
                            [
                                operation.increment("tokens.in", 3),
                                operation.increment("tokens.in", 4),
                            ],
                            {
                                concurrency: "unbounded",
                            },
                        );
                        return "ok";
                    });
                    const value = yield* child().pipe(
                        observe("drafting.publish"),
                    );
                    assert.strictEqual(value, "ok");

                    const completions = yield* completionsAfter(EVENT);
                    assert.strictEqual(completions.length, 1);
                    const [completion] = completions;
                    assert.strictEqual(
                        completion?.["operation.outcome"],
                        "success",
                    );
                    assert.strictEqual(
                        completion?.["model.provider"],
                        "scripted",
                    );
                    assert.strictEqual(completion?.["tokens.in"], 7);
                    assert.strictEqual(completion?.["practice.id"], "p1");
                    assert.strictEqual(
                        completion?.["summary.rejected_fields"],
                        1,
                    );

                    const capture = yield* TelemetryCapture;
                    const spans = yield* capture.spans;
                    const root = spans.find(
                        (span) => span.name === "drafting.publish",
                    );
                    const method = spans.find(
                        (span) => span.name === "Publication.publish",
                    );
                    assert.strictEqual(method?.parentSpanId, root?.spanId);
                    assert.strictEqual(
                        root?.attributes["operation.outcome"],
                        "success",
                    );
                }),
        );

        it.effect("keeps span identity separate from operation identity", () =>
            Effect.gen(function* () {
                yield* Effect.void.pipe(
                    observeOperation(
                        {
                            name: "publish",
                            spanName: "product.remote.drafting.publish",
                            boundary: "remote",
                            flowId: "separate-span",
                        },
                        policy,
                    ),
                );
                const capture = yield* TelemetryCapture;
                yield* capture.flush;
                const span = (yield* capture.spans).find(
                    (span) => span.name === "product.remote.drafting.publish",
                );
                assert.isDefined(span);
                assert.strictEqual(span?.attributes["operation.name"], "publish");
                assert.strictEqual(
                    (yield* capture.completions(EVENT))[0]?.["operation.name"],
                    "publish",
                );
                assert.isTrue(
                    (yield* capture.metricPoints).some(
                        (point) =>
                            point.name === "test.operations.completed" &&
                            point.attributes["operation"] === "publish",
                    ),
                );
            }),
        );

        it.effect("uses bounded product labels and keeps failure labels", () =>
            Effect.gen(function* () {
                yield* Effect.fail(new Refused({ code: "CUSTOM_STALE" })).pipe(
                    observeOperation(
                        {
                            name: "custom-publish",
                            spanName: "product.remote.drafting.custom-publish",
                            boundary: "remote",
                            flowId: "custom-labels",
                        },
                        {
                            ...policy,
                            metricLabels: (descriptor, completion) => ({
                                module: "drafting",
                                operation: descriptor.name,
                                boundary: descriptor.boundary,
                                outcome: completion.outcome,
                                invalid: "x".repeat(65),
                                "invalid key": "ignored",
                                ...Object.fromEntries(
                                    Array.from({ length: 20 }, (_, i) => [
                                        `extra${i}`,
                                        "bounded",
                                    ]),
                                ),
                            }),
                        },
                    ),
                    Effect.exit,
                );
                const capture = yield* TelemetryCapture;
                yield* capture.flush;
                const points = (yield* capture.metricPoints).filter(
                    (point) => point.attributes["operation"] === "custom-publish",
                );
                assert.isTrue(points.length > 0);
                for (const point of points) {
                    assert.strictEqual(point.attributes["module"], "drafting");
                    assert.strictEqual(
                        point.attributes["outcome"],
                        "expected_failure",
                    );
                    assert.strictEqual(point.attributes["invalid"], "other");
                    assert.notProperty(point.attributes, "invalid key");
                    assert.notProperty(point.attributes, "extra19");
                    assert.isAtMost(Object.keys(point.attributes).length, 18);
                }
                const failure = points.find(
                    (point) => point.name === "test.operations.failures",
                );
                assert.strictEqual(
                    failure?.attributes["error_code"],
                    "CUSTOM_STALE",
                );
                assert.strictEqual(
                    failure?.attributes["failure_kind"],
                    "expected",
                );
            }),
        );

        it.effect(
            "classifies a typed refusal once and keeps the error code",
            () =>
                Effect.gen(function* () {
                    const exit = yield* Effect.fail(
                        new Refused({ code: "STALE" }),
                    ).pipe(observe("drafting.publish"), Effect.exit);
                    assert.isTrue(Exit.isFailure(exit));
                    const completions = yield* completionsAfter(EVENT);
                    assert.deepStrictEqual(
                        completions.map((completion) => [
                            completion["operation.outcome"],
                            completion["operation.error_code"],
                        ]),
                        [["expected_failure", "STALE"]],
                    );
                }),
        );

        it.effect("logs a product domain refusal at info level", () =>
            Effect.gen(function* () {
                yield* Effect.fail(new Refused({ code: "DOMAIN_REFUSED" })).pipe(
                    observeOperation(
                        {
                            name: "domain-refusal",
                            boundary: "remote",
                            flowId: "domain",
                        },
                        {
                            ...policy,
                            classify: () => ({
                                outcome: "expected_failure",
                                failureKind: "domain",
                                errorCode: "DOMAIN_REFUSED",
                            }),
                        },
                    ),
                    Effect.exit,
                );
                const capture = yield* TelemetryCapture;
                yield* capture.flush;
                const completion = (yield* capture.logs).find(
                    (log) =>
                        log.attributes["operation.name"] === "domain-refusal",
                );
                assert.strictEqual(completion?.severity, "Info");
                assert.strictEqual(
                    completion?.attributes["operation.failure_kind"],
                    "domain",
                );
            }),
        );

        it.effect("classifies a defect once", () =>
            Effect.gen(function* () {
                yield* Effect.die("boom").pipe(
                    observe("drafting.publish"),
                    Effect.exit,
                );
                const completions = yield* completionsAfter(EVENT);
                assert.deepStrictEqual(
                    completions.map(
                        (completion) => completion["operation.outcome"],
                    ),
                    ["defect"],
                );
            }),
        );

        it.effect("still emits exactly one completion when interrupted", () =>
            Effect.gen(function* () {
                const started = yield* Deferred.make<void>();
                const fiber = yield* Deferred.succeed(started, undefined).pipe(
                    Effect.andThen(Effect.never),
                    observe("drafting.publish"),
                    Effect.forkChild,
                );
                yield* Deferred.await(started);
                yield* Fiber.interrupt(fiber);
                const completions = yield* completionsAfter(EVENT);
                assert.deepStrictEqual(
                    completions.map(
                        (completion) => completion["operation.outcome"],
                    ),
                    ["interrupted"],
                );
            }),
        );

        it.effect("keeps concurrent operations' summaries apart", () =>
            Effect.gen(function* () {
                const tagged = (value: string) =>
                    Effect.gen(function* () {
                        const operation = yield* OperationContext;
                        yield* operation.annotate({ "request.tag": value });
                    }).pipe(observe(`op.${value}`));
                yield* Effect.all([tagged("a"), tagged("b")], {
                    concurrency: "unbounded",
                });
                const completions = yield* completionsAfter(EVENT);
                assert.deepStrictEqual(
                    completions
                        .map((completion) => [
                            String(completion["operation.name"]),
                            String(completion["request.tag"]),
                        ])
                        .toSorted(([left = ""], [right = ""]) =>
                            left.localeCompare(right),
                        ),
                    [
                        ["op.a", "a"],
                        ["op.b", "b"],
                    ],
                );
            }),
        );

        it.effect("records bounded metrics with registered labels", () =>
            Effect.gen(function* () {
                yield* Effect.fail(new Refused({ code: "STALE" })).pipe(
                    observe("drafting.publish"),
                    Effect.exit,
                );
                const capture = yield* TelemetryCapture;
                yield* capture.flush;
                const failures = (yield* capture.metricPoints).filter(
                    (point) => point.name === "test.operations.failures",
                );
                // Metric state is process-wide and cumulative, so pick this test's series.
                const stale = failures.find(
                    (point) => point.attributes["error_code"] === "STALE",
                );
                assert.deepStrictEqual(stale?.attributes, {
                    operation: "drafting.publish",
                    boundary: "remote",
                    outcome: "expected_failure",
                    failure_kind: "expected",
                    error_code: "STALE",
                });
            }),
        );
    },
);
