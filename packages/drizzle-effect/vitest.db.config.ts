import { assertTestTarget } from "@dusk/test-db";
import { dbPreset } from "@dusk/test-db/vitest";
import * as Effect from "effect/Effect";
import { defineConfig } from "vitest/config";

const target = Effect.runSync(
    assertTestTarget({
        nodeEnv: process.env.NODE_ENV,
        url: process.env.TEST_DATABASE_URL,
    }),
);
const url = new URL(target.url);
if (
    target.database !== "dusk_shared_test" ||
    (url.hostname !== "localhost" && url.hostname !== "127.0.0.1") ||
    url.port !== "5432"
)
    throw new Error(
        "Self-tests require dusk_shared_test on localhost:5432 or 127.0.0.1:5432",
    );

export default defineConfig({
    ...dbPreset,
    test: { ...dbPreset.test, maxWorkers: 1, testTimeout: 5_000 },
});
