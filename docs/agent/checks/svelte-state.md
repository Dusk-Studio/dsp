---
paths:
    include:
        - "**/*.svelte"
        - "**/*.svelte.ts"
        - "**/*.svelte.js"
        - "**/+page.ts"
        - "**/+page.js"
        - "**/+layout.ts"
        - "**/+layout.js"
        - "**/*.server.ts"
        - "**/*.server.js"
        - "**/*.remote.ts"
        - "**/*.remote.js"
    exclude:
        - "packages/dusk-shared/**"
        - "**/node_modules/**"
        - "**/.svelte-kit/**"
        - "**/*.test.*"
        - "**/*.spec.*"
        - "**/{test,tests,__tests__}/**"
standard: "../svelte.md#state-ownership"
asks:
    - "Correct the owner, lifetime, refresh or submission path for changed state"
    - "Show observable evidence for the affected state"
---

# Svelte state

Follow changed values from the route or form to their readers. Check whether remounts reset work, old reads overwrite newer scope, refresh discards dirty edits or multiple owners submit the same state. Name the sequence that exposes the problem.
