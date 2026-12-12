# Observability

`@dusk/observability` exports server telemetry through Effect-native OTLP (`effect/observability`). It owns the mechanism: the export graph, credential redaction, the per-operation completion event and test capture. Each product owns its service identity, operation names, outcome classification, completion event name and any extra redaction patterns.

| Entry point                     | What it is                                                                |
| ------------------------------- | ------------------------------------------------------------------------- |
| `@dusk/observability`           | `ObservabilityLive`, `observeOperation`, `OperationContext`, redaction    |
| `@dusk/observability/policy`    | Pure policy types, defaults and redaction helpers; no Effect or exporters |
| `@dusk/observability/operation` | Operation context and completion vocabulary without exporters             |
| `@dusk/observability/testing`   | `TelemetryCapture` and `telemetryCaptureLayer`                            |

Use `/policy` and `/operation` in service tags and product vocabulary. Import the root entry in live composition, where the exporter graph belongs. The root entry keeps its existing API.

## Export graph

`ObservabilityLive(config, policy)` builds one scoped graph per process:

- `mode: "otlp"` installs separate `OtlpTracer`, `OtlpMetrics` and `OtlpLogger` layers, so each signal keeps its own headers (for example Axiom's events and metrics datasets). They share one `Flusher`.
- Every signal is encoded through `safeSerialization(policy)`, so spans, metrics, log records and the exception fields the tracer renders from a failure cause all pass the redaction policy before protobuf encoding.
- A JSON console logger (`safeConsoleLogger`, formatting through `safeLogFormat`) runs alongside the OTLP logger. Its lines pass the same policy, and values nested past eight levels are replaced with `[REDACTED]`.
- `mode: "console"` installs only the console logger.

Closing the host scope drains the exporters within `shutdownTimeout` (default 5 seconds). `flushTelemetry(timeout)` drains them on demand, for example at the end of a Trigger attempt. A flush is not proof of delivery: it skips exporters inside their disable window and does not await exports already in flight.

There is no Node SDK, import hook or auto-instrumentation. Node HTTP, `pg` and Undici produce no spans on their own; the product adds explicit adapter spans where timing matters.

## Redaction

`defaultRedactionPolicy` strips credentials from every attribute, event, link, status message, log body and resource:

- Keys such as `authorization`, `cookie`, `password`, `secret`, `token`, `api_key`, `credentials` and `connection_string` lose their whole value. Key matching ignores case and treats `_`, `.` and `-` as equivalent separators.
- Values lose bearer and basic credentials, URL user info, signed-URL and token query parameters, `key=value` secrets, JWTs and common provider key formats.
- Attribute lists and strings are bounded by `maxAttributes` and `maxStringLength`.

`extendRedactionPolicy` adds product patterns to the defaults. Key patterns may carry any flags; each check matches with a fresh copy, so a global pattern never skips a key. Redaction covers secrets and credentials only. It is not a privacy filter: a bounded string can still carry user content.

## Operations

`observeOperation(descriptor, policy)` wraps one boundary operation (a remote, loader, route, job or worker attempt):

- It opens a span named for the registered operation and provides `OperationContext`. `descriptor.spanName` sets a separate span name; `descriptor.name` stays the operation value in completions and metric labels.
- It emits exactly one completion for success, typed failure, defect and interruption. The completion runs in an uninterruptible finalizer, and elapsed time comes from Effect's clock.
- The completion is a log record named `policy.event`, correlated with the span, plus the same attributes on the span. `policy.classify(exit)` decides the outcome, failure kind and error code.
- `policy.metrics` (from `makeOperationMetrics`) records duration, completions and failures. The common labels are the operation, boundary and outcome; failures add failure kind and error code. A label value that is not a short token becomes `other`.
- `policy.metricLabels(descriptor, completion)` replaces the common labels with the product's own, for example to add a module. Keys must be short tokens, at most 16 are kept, and each value passes the same short-token rule. Failure kind and error code are still added.

`policy.fields` names the boundary-owned fields (operation name, boundary, outcome, failure kind, error code, duration, flow ID); the defaults are `operation.*` and `flow.id`.

Child methods add to the completion through `OperationContext.annotate` and `increment`, never by annotating the current span. Reserved keys (operation and flow fields, plus `policy.reservedKeys`) are ignored and counted in `summary.rejected_fields`. Each operation owns its summary, so concurrent operations never share fields.

## Testing

`telemetryCaptureLayer(policy)` runs the real tracer, logger and metrics exporters with the production redaction and the real OTLP JSON encoder, then records the projected signals in memory instead of sending them. Build it per test (`layer(telemetryCaptureLayer(), { buildPerTest: true })`) and read `spans`, `logs`, `metricPoints`, `completions(event)` and `wire` after `flush`. Metric state is process-wide and cumulative, so select the series a test produced by its labels.
