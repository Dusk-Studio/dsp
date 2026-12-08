---
paths:
    include:
        - "**/*.test.*"
        - "**/*.spec.*"
    exclude:
        - "packages/dusk-shared/**"
        - "**/node_modules/**"
        - "**/.svelte-kit/**"
standard: "../testing.md#what-to-test"
asks:
    - "Fewer or smaller tests"
---

# Test signal

Look at added or expanded tests for duplicated behavior, assertions that mirror mock wiring and cases that could extend an existing table. Ask to fold, narrow or delete a case, or replace it with a smaller case at a lower layer. Requests for new coverage belong to general review.
