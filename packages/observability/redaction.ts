import { Effect, Layer } from "effect";
import {
    OtlpSerialization,
    type OtlpLogger,
    type OtlpMetrics,
    type OtlpResource,
    type OtlpTracer,
} from "effect/observability";

type AnyValue = OtlpResource.AnyValue;
type KeyValue = OtlpResource.KeyValue;
type LogsData = OtlpLogger.LogsData;
type MetricsData = OtlpMetrics.MetricsData;
type TraceData = OtlpTracer.TraceData;

import {
    isSecretKey,
    REDACTED,
    redactString,
    type RedactionPolicy,
} from "./policy.ts";
export {
    defaultRedactionPolicy,
    extendRedactionPolicy,
    isSecretKey,
    REDACTED,
    redactString,
    type RedactionPolicy,
} from "./policy.ts";

function projectValue(policy: RedactionPolicy, value: AnyValue): AnyValue {
    if (typeof value.stringValue === "string")
        return { ...value, stringValue: redactString(policy, value.stringValue) };
    if (value.arrayValue)
        return {
            ...value,
            arrayValue: {
                values: value.arrayValue.values
                    .slice(0, policy.maxAttributes)
                    .map((item) => projectValue(policy, item)),
            },
        };
    if (value.kvlistValue)
        return {
            ...value,
            kvlistValue: {
                values: projectAttributes(policy, value.kvlistValue.values).kept,
            },
        };
    if (value.bytesValue) return { stringValue: REDACTED };
    return value;
}

function projectAttributes(
    policy: RedactionPolicy,
    attributes: ReadonlyArray<KeyValue>,
): { kept: Array<KeyValue>; dropped: number } {
    const kept = attributes.slice(0, policy.maxAttributes).map((attribute) => ({
        key: attribute.key,
        value: isSecretKey(policy, attribute.key)
            ? { stringValue: REDACTED }
            : projectValue(policy, attribute.value),
    }));
    return { kept, dropped: Math.max(0, attributes.length - kept.length) };
}

function withAttributes<T extends { attributes: Array<KeyValue> }>(
    policy: RedactionPolicy,
    item: T,
    dropped: number,
): T & { droppedAttributesCount: number } {
    const projected = projectAttributes(policy, item.attributes);
    return {
        ...item,
        attributes: projected.kept,
        droppedAttributesCount: dropped + projected.dropped,
    };
}

export function projectTraces(
    policy: RedactionPolicy,
    data: TraceData,
): TraceData {
    return {
        resourceSpans: data.resourceSpans.map((resourceSpan) => ({
            ...resourceSpan,
            resource: withAttributes(
                policy,
                resourceSpan.resource,
                resourceSpan.resource.droppedAttributesCount,
            ),
            scopeSpans: resourceSpan.scopeSpans.map((scopeSpan) => ({
                ...scopeSpan,
                spans: scopeSpan.spans.map((span) => {
                    const projected = withAttributes(
                        policy,
                        span,
                        span.droppedAttributesCount,
                    );
                    return {
                        ...projected,
                        name: redactString(policy, span.name),
                        events: span.events.map((event) => ({
                            ...withAttributes(
                                policy,
                                event,
                                event.droppedAttributesCount,
                            ),
                            name: redactString(policy, event.name),
                        })),
                        links: span.links.map((link) =>
                            withAttributes(
                                policy,
                                link,
                                link.droppedAttributesCount,
                            ),
                        ),
                        status:
                            span.status.message === undefined
                                ? span.status
                                : {
                                      ...span.status,
                                      message: redactString(
                                          policy,
                                          span.status.message,
                                      ),
                                  },
                    };
                }),
            })),
        })),
    };
}

export function projectLogs(policy: RedactionPolicy, data: LogsData): LogsData {
    return {
        resourceLogs: data.resourceLogs.map((resourceLog) => ({
            ...resourceLog,
            ...(resourceLog.resource
                ? {
                      resource: withAttributes(
                          policy,
                          resourceLog.resource,
                          resourceLog.resource.droppedAttributesCount,
                      ),
                  }
                : {}),
            scopeLogs: resourceLog.scopeLogs.map((scopeLog) => ({
                ...scopeLog,
                ...(scopeLog.logRecords
                    ? {
                          logRecords: scopeLog.logRecords.map((record) => ({
                              ...withAttributes(
                                  policy,
                                  record,
                                  record.droppedAttributesCount,
                              ),
                              ...(record.body
                                  ? { body: projectValue(policy, record.body) }
                                  : {}),
                          })),
                      }
                    : {}),
            })),
        })),
    };
}

type ResourceMetrics = MetricsData["resourceMetrics"][number];
type ScopeMetrics = ResourceMetrics["scopeMetrics"][number];
type MetricRecord = ScopeMetrics["metrics"][number];

function projectPoints<P extends { attributes?: Array<KeyValue> }>(
    policy: RedactionPolicy,
    points: Array<P>,
): Array<P> {
    return points.map((point) =>
        point.attributes
            ? {
                  ...point,
                  attributes: projectAttributes(policy, point.attributes).kept,
              }
            : point,
    );
}

function projectMetric(
    policy: RedactionPolicy,
    metric: MetricRecord,
): MetricRecord {
    const { gauge, sum, histogram, exponentialHistogram, summary } = metric;
    return {
        ...metric,
        ...(gauge
            ? {
                  gauge: {
                      ...gauge,
                      dataPoints: projectPoints(policy, gauge.dataPoints),
                  },
              }
            : {}),
        ...(sum
            ? {
                  sum: {
                      ...sum,
                      dataPoints: projectPoints(policy, sum.dataPoints),
                  },
              }
            : {}),
        ...(histogram
            ? {
                  histogram: {
                      ...histogram,
                      dataPoints: projectPoints(policy, histogram.dataPoints),
                  },
              }
            : {}),
        ...(exponentialHistogram
            ? {
                  exponentialHistogram: {
                      ...exponentialHistogram,
                      dataPoints: projectPoints(
                          policy,
                          exponentialHistogram.dataPoints,
                      ),
                  },
              }
            : {}),
        ...(summary
            ? {
                  summary: {
                      ...summary,
                      dataPoints: projectPoints(policy, summary.dataPoints),
                  },
              }
            : {}),
    };
}

export function projectMetrics(
    policy: RedactionPolicy,
    data: MetricsData,
): MetricsData {
    return {
        resourceMetrics: data.resourceMetrics.map((resourceMetric) => ({
            ...resourceMetric,
            ...(resourceMetric.resource
                ? {
                      resource: withAttributes(
                          policy,
                          resourceMetric.resource,
                          resourceMetric.resource.droppedAttributesCount,
                      ),
                  }
                : {}),
            scopeMetrics: resourceMetric.scopeMetrics.map((scopeMetric) => ({
                ...scopeMetric,
                metrics: scopeMetric.metrics.map((metric) =>
                    projectMetric(policy, metric),
                ),
            })),
        })),
    };
}

/**
 * Wraps OTLP serialization so every signal, including exceptions the tracer
 * renders from a failure cause, passes the redaction policy before encoding.
 */
export const safeSerialization = (
    policy: RedactionPolicy,
    wire: Layer.Layer<OtlpSerialization.OtlpSerialization> = OtlpSerialization.layerProtobuf,
): Layer.Layer<OtlpSerialization.OtlpSerialization> =>
    Layer.effect(
        OtlpSerialization.OtlpSerialization,
        Effect.gen(function* () {
            const encode = yield* OtlpSerialization.OtlpSerialization;
            return OtlpSerialization.OtlpSerialization.of({
                traces: (data) => encode.traces(projectTraces(policy, data)),
                metrics: (data) => encode.metrics(projectMetrics(policy, data)),
                logs: (data) => encode.logs(projectLogs(policy, data)),
            });
        }),
    ).pipe(Layer.provide(wire));
