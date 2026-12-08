---
paths:
    include:
        - "packages/{db,email,geo,keystore,logger,logic,objectstorage,observability,settings}/**/*.{ts,mts}"
        - "apps/{orchestrator,worker}/src/**/*.{ts,mts}"
        - "apps/*/src/lib/forms/**/*.{ts,mts}"
        - "apps/*/src/lib/server/**/*.{ts,mts}"
        - "apps/*/src/**/*.{server,remote}.{ts,mts}"
        - "apps/*/src/routes/**/+server.{ts,mts}"
    exclude:
        - "packages/dusk-shared/**"
        - "**/node_modules/**"
        - "**/.svelte-kit/**"
        - "**/*.d.{ts,mts}"
        - "**/*.config.*"
        - "**/*.test.*"
        - "**/*.spec.*"
        - "**/{test,tests,__tests__}/**"
standard: "../effect.md#service-boundaries"
asks:
    - "Correct service dependencies, runtime placement or transaction-aware injection"
    - "Correct contract ownership, decoding or typed error translation"
---

# Effect services

Look at changes that create, move or call an Effect service. Check hidden dependencies, runtimes created inside logic and failures translated before the adapter has the context to classify them. Point to the changed code and the owning service or boundary.
