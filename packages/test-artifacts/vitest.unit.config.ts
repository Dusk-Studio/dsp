import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        include: ["*.test.ts"],
        maxWorkers: 2,
        // Load the Effect helpers against this runner's Vitest peer instance.
        server: { deps: { inline: ["@effect/vitest"] } },
    },
});
