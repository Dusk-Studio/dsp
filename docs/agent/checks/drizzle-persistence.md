---
paths:
    include:
        - "packages/{db,logic}/**/*.{ts,mts}"
        - "apps/{orchestrator,worker}/src/**/*.{ts,mts}"
        - "apps/*/src/lib/server/**/*.{ts,mts}"
        - "apps/*/src/**/*.{server,remote}.{ts,mts}"
        - "apps/*/src/routes/**/+server.{ts,mts}"
        - "**/*.sql"
    exclude:
        - "packages/dusk-shared/**"
        - "**/node_modules/**"
        - "**/.svelte-kit/**"
        - "**/*.d.{ts,mts}"
        - "**/*.test.*"
        - "**/*.spec.*"
        - "**/{test,tests,__tests__}/**"
standard: "../drizzle.md"
asks:
    - "Correct a schema constraint, migration order or durable write fence"
    - "Show focused database evidence for the affected invariant"
    - "Fix a query that breaks the Queries rules"
    - "Show the plan or query-count budget for a changed hot path"
---

# Drizzle persistence

Follow changed schema, generated SQL and durable writes. Check unique targets, transaction scope and stale attempts that can still complete. Name the row or transition that would break, plus the migration or DB case that can expose it.

Hold changed queries to the [Queries rules](../drizzle.md#queries): one round trip per read, named columns, keyset pages, a matching index for each hot query, guarded atomic writes, a fixed lock order, and the tenant scope. Name the query and the data growth that would slow or break it.
