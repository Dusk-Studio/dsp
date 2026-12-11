import { defineConfig } from "vitest/config";
export default defineConfig({
    test: {
        include: ["**/*.db.test.ts"],
        testTimeout: 240_000,
        hookTimeout: 60_000,
    },
});
