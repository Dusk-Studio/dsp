import { defineConfig } from "vitest/config";
export default defineConfig({
    test: {
        retry: 0,
        allowOnly: !process.env.CI,
        include: ["**/*.db.test.ts"],
        testTimeout: 240_000,
        hookTimeout: 60_000,
    },
});
