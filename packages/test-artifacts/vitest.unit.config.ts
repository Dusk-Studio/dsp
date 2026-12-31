import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        retry: 0,
        allowOnly: !process.env.CI,
        include: ["*.test.ts"],
        maxWorkers: 2,
        // Load the Effect helpers against this runner's Vitest peer instance.
        server: { deps: { inline: ["@effect/vitest"] } },
    },
});
