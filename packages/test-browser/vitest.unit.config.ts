import { defineConfig } from "vitest/config";
export default defineConfig({
    test: { include: ["*.test.ts"], exclude: ["*.db.test.ts"], maxWorkers: 2 },
});
