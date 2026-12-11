import { Context, Effect, Layer, Logger } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import {
    OtlpExporter,
    OtlpLogger,
    OtlpMetrics,
    OtlpSerialization,
    OtlpTracer,
    type OtlpResource,
} from "effect/observability";

import {
    defaultRedactionPolicy,
    projectLogs,
    projectMetrics,
    projectTraces,
    type RedactionPolicy,
} from "./redaction.ts";

type AnyValue = OtlpResource.AnyValue;
type KeyValue = OtlpResource.KeyValue;

export type CapturedSpan = {
    readonly name: string;
    readonly traceId: string;
    readonly spanId: string;
    readonly parentSpanId: string | undefined;
    readonly attributes: Readonly<Record<string, unknown>>;
    readonly statusCode: number;
    readonly statusMessage: string | undefined;
    readonly events: ReadonlyArray<{
        readonly name: string;
        readonly attributes: Readonly<Record<string, unknown>>;
    }>;
};

export type CapturedLog = {
    readonly body: unknown;
    readonly severity: string | undefined;
    readonly attributes: Readonly<Record<string, unknown>>;
    readonly traceId: string | undefined;
    readonly spanId: string | undefined;
};

export type CapturedMetricPoint = {
    readonly name: string;
    readonly attributes: Readonly<Record<string, unknown>>;
};

function plain(value: AnyValue): unknown {
    if (value.stringValue !== undefined && value.stringValue !== null)
        return value.stringValue;
    if (value.boolValue !== undefined && value.boolValue !== null)
        return value.boolValue;
    if (value.intValue !== undefined && value.intValue !== null)
        return Number(value.intValue);
    if (value.doubleValue !== undefined && value.doubleValue !== null)
        return value.doubleValue;
    if (value.arrayValue) return value.arrayValue.values.map(plain);
    if (value.kvlistValue) return record(value.kvlistValue.values);
    return undefined;
}

function record(
    attributes: ReadonlyArray<KeyValue> | undefined,
): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const attribute of attributes ?? [])
        result[attribute.key] = plain(attribute.value);
    return result;
}

function hex(value: string | Uint8Array | undefined): string | undefined {
    if (value === undefined || typeof value === "string") return value;
    return Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join(
        "",
    );
}

/**
 * Captures exactly what the process would send: signals pass the production
 * redaction policy and the real OTLP JSON encoder, then land in memory.
 */
export class TelemetryCapture extends Context.Service<
    TelemetryCapture,
    {
        /** Drains every exporter. Close joined child work before calling it. */
        readonly flush: Effect.Effect<void>;
        readonly spans: Effect.Effect<ReadonlyArray<CapturedSpan>>;
        readonly logs: Effect.Effect<ReadonlyArray<CapturedLog>>;
        readonly metricPoints: Effect.Effect<ReadonlyArray<CapturedMetricPoint>>;
        /** Attributes of every log record whose body is `event`. */
        readonly completions: (
            event: string,
        ) => Effect.Effect<ReadonlyArray<Record<string, unknown>>>;
        /** Every encoded request body, for canary scans over the wire format. */
        readonly wire: Effect.Effect<ReadonlyArray<string>>;
    }
>()("dusk/TelemetryCapture") {}

const captureUrl = (signal: string) =>
    `http://telemetry-capture.invalid/v1/${signal}`;

export const telemetryCaptureLayer = (
    policy: RedactionPolicy = defaultRedactionPolicy,
): Layer.Layer<TelemetryCapture | OtlpExporter.Flusher> =>
    // Unwrapped per build, so `buildPerTest` gets fresh buffers.
    Layer.unwrap(Effect.sync(() => captureGraph(policy)));

function captureGraph(
    policy: RedactionPolicy,
): Layer.Layer<TelemetryCapture | OtlpExporter.Flusher> {
    const spans: Array<CapturedSpan> = [];
    const logs: Array<CapturedLog> = [];
    const points: Array<CapturedMetricPoint> = [];
    const bodies: Array<string> = [];
    const decoder = new TextDecoder();

    const recording = Layer.effect(
        OtlpSerialization.OtlpSerialization,
        Effect.gen(function* () {
            const json = yield* OtlpSerialization.OtlpSerialization;
            return OtlpSerialization.OtlpSerialization.of({
                traces: (data) => {
                    const projected = projectTraces(policy, data);
                    for (const resource of projected.resourceSpans)
                        for (const scope of resource.scopeSpans)
                            for (const span of scope.spans)
                                spans.push({
                                    name: span.name,
                                    traceId: span.traceId,
                                    spanId: span.spanId,
                                    parentSpanId: span.parentSpanId,
                                    attributes: record(span.attributes),
                                    statusCode: span.status.code,
                                    statusMessage: span.status.message,
                                    events: span.events.map((event) => ({
                                        name: event.name,
                                        attributes: record(event.attributes),
                                    })),
                                });
                    return json.traces(projected);
                },
                metrics: (data) => {
                    const projected = projectMetrics(policy, data);
                    for (const resource of projected.resourceMetrics)
                        for (const scope of resource.scopeMetrics)
                            for (const metric of scope.metrics)
                                for (const point of [
                                    ...(metric.sum?.dataPoints ?? []),
                                    ...(metric.gauge?.dataPoints ?? []),
                                    ...(metric.histogram?.dataPoints ?? []),
                                ])
                                    points.push({
                                        name: metric.name,
                                        attributes: record(point.attributes),
                                    });
                    return json.metrics(projected);
                },
                logs: (data) => {
                    const projected = projectLogs(policy, data);
                    for (const resource of projected.resourceLogs)
                        for (const scope of resource.scopeLogs)
                            for (const log of scope.logRecords ?? [])
                                logs.push({
                                    body: log.body ? plain(log.body) : undefined,
                                    severity: log.severityText,
                                    attributes: record(log.attributes),
                                    traceId: hex(log.traceId),
                                    spanId: hex(log.spanId),
                                });
                    return json.logs(projected);
                },
            });
        }),
    ).pipe(Layer.provide(OtlpSerialization.layerJson));

    const client = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
            Effect.sync(() => {
                if (request.body._tag === "Uint8Array")
                    bodies.push(decoder.decode(request.body.body));
                return HttpClientResponse.fromWeb(
                    request,
                    new Response(null, { status: 200 }),
                );
            }),
        ),
    );

    const resource = { serviceName: "telemetry-capture", serviceVersion: "test" };
    const signals = Layer.mergeAll(
        OtlpTracer.layer({ url: captureUrl("traces"), resource }),
        OtlpMetrics.layer({ url: captureUrl("metrics"), resource }),
        Logger.layer([OtlpLogger.make({ url: captureUrl("logs"), resource })], {
            mergeWithExisting: false,
        }),
    ).pipe(
        Layer.provideMerge(OtlpExporter.layerFlusher),
        Layer.provide(recording),
        Layer.provide(client),
    );

    const capture = Layer.effect(
        TelemetryCapture,
        Effect.gen(function* () {
            const flusher = yield* OtlpExporter.Flusher;
            return TelemetryCapture.of({
                flush: flusher.flush,
                spans: Effect.sync(() => [...spans]),
                logs: Effect.sync(() => [...logs]),
                metricPoints: Effect.sync(() => [...points]),
                completions: (event) =>
                    Effect.sync(() =>
                        logs
                            .filter((log) => log.body === event)
                            .map((log) => ({ ...log.attributes })),
                    ),
                wire: Effect.sync(() => [...bodies]),
            });
        }),
    );

    return capture.pipe(Layer.provideMerge(signals));
}
