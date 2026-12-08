import { defineConfig } from "vitest/config";

import { dbPreset } from "./vitest.ts";

export default defineConfig({
    ...dbPreset,
    test: {
        ...dbPreset.test,
        maxWorkers: 2,
        globalSetup: ["./test/template.ts", ...dbPreset.test.globalSetup],
    },
});
