# Effect services and errors

## Service boundaries

The [effect-services check](checks/effect-services.md) reviews this section.

### Dependencies and execution

- Use a small service tag for each infrastructure capability and require only the services an operation uses, because a dependency bag hides what the operation can touch. Pass business inputs explicitly and read authenticated request context from the service established by the entry point.
- Compose concrete Layers at the host or test entry point and execute Effect there, because a runtime inside logic bypasses the host's resources and test Layers. Use scoped acquisition and release so interruption still closes resources.
- Use the injected database and the repo's transaction helper, because opening a connection in workflow code can silently leave the active transaction. Choose the scope at the [durable write boundary](drizzle.md#fence-durable-transitions).
- Keep deterministic, infallible calculations plain so callers can run them without a runtime. Use the Effect requirement and error channels when an operation needs services or typed failure.

### Contracts and failures

- Decode external inputs and persisted job data with the owning Effect Schema before use, because static types cannot validate a request, queued payload or checkpoint. Derive contract types from the owner's schemas or inferred rows so the definitions cannot drift. Ban Zod in the product's own `no-restricted-imports` oxlint rule and enable `dusk/no-type-assertion` (syntax-only, allowing `as const`) to catch type assertions; `sindri quality` runs both. [Product lint rules](../../packages/sindri/README.md#lint-rules-belong-to-the-product).
- Put contracts with their real owner, because a view changes with its projection and a command changes with its operation. Put a tagged error where its failure is defined and export contracts through declared package entry points when crossing packages. With `source.exports` set, Sindri checks those imports with `sindri/exports`.
- Translate unexpected failures into typed errors at the adapter that knows the operation. Keep the immediate cause in process because later wrapping loses the origin. Map expected tags to allowlisted public errors at the transport boundary so framework responses and raw diagnostics stay out of shared logic and off the wire. See the [export rules](observability.md#protect-exported-evidence).
