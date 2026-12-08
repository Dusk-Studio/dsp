# Business logic and jobs

## Find the owner

- Trace a changed fact or rule from its stored fields to predicates, projections and affected callers before editing, because the same decision can hide in a route, job, aggregate or derived figure.
- Keep reusable policy, lifecycle and calculations beside the domain facts they read. Put rules over workflow state with the workflow, because the next caller should reach the same decision through the same owner.
- Follow the repo's layers from durable representation through capabilities and domain rules to workflows and transport. Move shared policy below dependent workflows when they would import each other, because cycles obscure ownership. Sindri checks configured layer direction with `sindri/layer-direction`.
- Keep one invariant or transaction together, because splitting it into forwarding helpers makes callers learn the ordering. Inspect cohesion before adding to a catch-all file, a coordinator with unrelated transactions or an API used only by tests.
- Keep provider wire translation at the adapter and product decisions at the workflow, because a provider response has no authority to set product state. Return derived figures, status and permitted actions from the owner so clients and jobs use the same rules.

## Background work

- Give work a durable job when it must retry, resume or report progress after the request ends, because a request cannot own work that outlives it.
- Apply the [input decoding rule](effect.md#contracts-and-failures) to job payloads and checkpoints on first use and replay. Distinguish queued, running and terminal states so consumers can tell acceptance from completion.
- Bound retries, timeouts and concurrency. Retry transient failures, stop on deterministic refusals and check cancellation between stages, because stale attempts can keep consuming resources after their result is useless.
- Checkpoint only after effects are durable and reuse a stable idempotency key for external effects, because replay can start after the effect happened. Reauthorize replay before returning an old result, because the caller's scope may have changed. Follow the [write fence](drizzle.md#fence-durable-transitions) and [queue correlation](observability.md#correlate-queue-attempts).
