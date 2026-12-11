import { Duration, Effect, Layer, Logger } from "effect";
import { FetchHttpClient, type HttpClient } from "effect/http";
import {
    OtlpExporter,
    OtlpLogger,
    OtlpMetrics,
    OtlpSerialization,
    OtlpTracer,
} from "effect/observability";

import {
    isSecretKey,
    REDACTED,
    redactString,
    safeSerialization,
    type RedactionPolicy,
} from "./redaction.ts";

export type SignalEndpoint = {
    readonly url: string;
    /** Per-signal headers, e.g. a vendor dataset header next to the bearer token. */
    readonly headers?: Readonly<Record<string, string>> | undefined;
};

export type ObservabilityResource = {
    readonly serviceName: string;
    readonly serviceVersion: string;
    readonly attributes?: Readonly<Record<string, string>> | undefined;
};

export type ObservabilityConfig =
    | { readonly mode: "console"; readonly resource: ObservabilityResource }
    | {
          readonly mode: "otlp";
          readonly resource: ObservabilityResource;
          readonly traces: SignalEndpoint;
          readonly metrics: SignalEndpoint;
          readonly logs: SignalEndpoint;
          readonly exportInterval?: Duration.Input | undefined;
          /** Upper bound on the export drain when the host scope closes. */
          readonly shutdownTimeout?: Duration.Input | undefined;
      };

function redactUnknown(
    policy: RedactionPolicy,
    value: unknown,
    depth = 0,
): unknown {
    if (typeof value === "string") return redactString(policy, value);
    if (value === null || typeof value !== "object") return value;
    // Past the depth bound nothing is walked, so nothing unredacted may leave.
    if (depth > 8) return REDACTED;
    if (Array.isArray(value))
        return value
            .slice(0, policy.maxAttributes)
            .map((item) => redactUnknown(policy, item, depth + 1));
    const projected: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value).slice(
        0,
        policy.maxAttributes,
    ))
        projected[key] = isSecretKey(policy, key)
            ? REDACTED
            : redactUnknown(policy, item, depth + 1);
    return projected;
}

/** One JSON line per log entry, after the redaction policy. */
export const safeLogFormat = (policy: RedactionPolicy) =>
    Logger.formatStructured.pipe(
        Logger.map((entry) => JSON.stringify(redactUnknown(policy, entry))),
    );

/** A JSON console logger whose lines pass the same redaction as OTLP signals. */
export const safeConsoleLogger = (policy: RedactionPolicy) =>
    Logger.withConsoleLog(safeLogFormat(policy));

/**
 * One scoped export graph per process: separate trace, metric and log layers
 * (each keeps its own headers), all encoded through the redaction policy, plus
 * the safe console logger. Closing the host scope drains exporters within
 * `shutdownTimeout`.
 */
export const ObservabilityLive = (
    config: ObservabilityConfig,
    policy: RedactionPolicy,
    httpClient: Layer.Layer<HttpClient.HttpClient> = FetchHttpClient.layer,
): Layer.Layer<OtlpExporter.Flusher> => {
    const console = safeConsoleLogger(policy);
    if (config.mode === "console")
        return Layer.mergeAll(
            OtlpExporter.layerFlusher,
            Logger.layer([console], { mergeWithExisting: false }),
        );

    const resource = {
        serviceName: config.resource.serviceName,
        serviceVersion: config.resource.serviceVersion,
        ...(config.resource.attributes
            ? { attributes: { ...config.resource.attributes } }
            : {}),
    };
    const common = {
        resource,
        exportInterval: config.exportInterval,
        shutdownTimeout: config.shutdownTimeout ?? Duration.seconds(5),
    };
    // Console and OTLP log records install together so neither replaces the other.
    const loggers = Logger.layer(
        [
            console,
            OtlpLogger.make({
                ...common,
                url: config.logs.url,
                headers: config.logs.headers,
            }),
        ],
        { mergeWithExisting: false },
    );
    return Layer.mergeAll(
        OtlpTracer.layer({
            ...common,
            url: config.traces.url,
            headers: config.traces.headers,
        }),
        OtlpMetrics.layer({
            ...common,
            url: config.metrics.url,
            headers: config.metrics.headers,
        }),
        loggers,
    ).pipe(
        Layer.provideMerge(OtlpExporter.layerFlusher),
        Layer.provide(safeSerialization(policy, OtlpSerialization.layerProtobuf)),
        Layer.provide(httpClient),
    );
};

/**
 * Drains every exporter, bounded. A flush is not proof of delivery: it skips
 * exporters inside their disable window and does not await exports already in
 * flight.
 */
export const flushTelemetry = (timeout: Duration.Input = Duration.seconds(2)) =>
    Effect.serviceOption(OtlpExporter.Flusher).pipe(
        Effect.flatMap((flusher) =>
            flusher._tag === "Some"
                ? flusher.value.flush.pipe(
                      Effect.timeoutOption(timeout),
                      Effect.asVoid,
                  )
                : Effect.void,
        ),
    );
