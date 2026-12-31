import { fileURLToPath } from "node:url";

import { configDefaults, type ViteUserConfig } from "vitest/config";

const testDefaults = { retry: 0, allowOnly: !process.env.CI };

export const unitPreset = {
    test: {
        ...testDefaults,
        include: ["**/*.test.ts"],
        exclude: [
            ...configDefaults.exclude,
            "**/*.db.test.ts",
            "**/*.external.test.ts",
        ],
    },
} satisfies ViteUserConfig;

export const dbPreset = {
    test: {
        ...testDefaults,
        pool: "forks",
        fileParallelism: true,
        testTimeout: 30_000,
        hookTimeout: 30_000,
        include: ["**/*.db.test.ts"],
        globalSetup: [
            fileURLToPath(new URL("./global-setup.ts", import.meta.url)),
        ],
        setupFiles: [fileURLToPath(new URL("./setup.ts", import.meta.url))],
        sequence: { setupFiles: "list" },
    },
} satisfies ViteUserConfig;

export const externalPreset = {
    test: {
        ...testDefaults,
        include: ["**/*.external.test.ts"],
        testTimeout: 30_000,
    },
} satisfies ViteUserConfig;
