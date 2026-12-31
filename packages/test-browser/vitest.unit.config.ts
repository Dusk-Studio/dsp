import { defineConfig } from "vitest/config";
export default defineConfig({
    test: {
        retry: 0,
        allowOnly: !process.env.CI,
        include: ["*.test.ts"],
        exclude: ["*.db.test.ts"],
        maxWorkers: 2,
    },
});
