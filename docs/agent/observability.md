# OpenTelemetry with Effect

## Finish the operation once

- Give an operation one terminal telemetry owner and emit structured completion inside its named span, because several emitters can count one failure twice. Measure through stream completion or cancellation and record durable success after commit so telemetry describes the outcome.
- Use an interruption-safe finalizer and preserve the original exit, because a failure in telemetry can otherwise replace the operation's result. Handle the full emitter cause if it can defect. Annotate the owning span explicitly when nested work is running, because the current span can be a child.
- Give each external attempt its own child span and keep retries outside it, because the overall operation and each provider attempt have different latency and outcomes.
- Distinguish refusals, dependency failures, timeouts, interruptions, defects, and work skipped or deferred, because an operator needs to know which outcome warrants action. Treat durable state as unknown after a timeout until checked, because the write may have committed.

## Correlate queue attempts

- Carry the flow ID and trace parent at dispatch, validate trace context on receipt, and record the attempt on its own span, because a queue splits execution across processes and retries can outlive the first trace.

## Protect exported evidence

- Bootstrap the SDK once per host and bound flushing at worker or process exit, because duplicate exporters double-count and an unbounded flush delays shutdown. Limit SDK imports to the bootstrap package with the product's own `no-restricted-imports` oxlint rule, and console output with `no-console`; `sindri quality` runs both. [Product lint rules](../../packages/sindri/README.md#lint-rules-belong-to-the-product).
- Export only allowlisted, normalized fields, because traces and logs leave the request boundary. Keep raw causes in process and omit credentials, signed URLs and payloads from evidence. Bound metric dimensions so a resource identifier cannot create an unbounded set of time series.
- Prove changes to the export pipeline with the receiving collector, because annotations in process do not show what survives export or redaction.
