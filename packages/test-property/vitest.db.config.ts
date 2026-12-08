import { fileURLToPath } from "node:url";

import { dbPreset } from "@dusk/test-db/vitest";
import { defineConfig } from "vitest/config";

export default defineConfig({
    ...dbPreset,
    test: {
        ...dbPreset.test,
        maxWorkers: 1,
        globalSetup: [
            fileURLToPath(
                new URL("../test-db/test/template.ts", import.meta.url),
            ),
            ...dbPreset.test.globalSetup,
        ],
    },
});
