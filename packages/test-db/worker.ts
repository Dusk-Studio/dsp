import { Context, Effect, Layer } from "effect";
import { inject } from "vitest";

import type {} from "./global-setup.ts";
import type { TestResourceWorker } from "./resources.ts";
import { assertTestTarget, TestTargetError } from "./target.ts";

export class TestWorker extends Context.Service<TestWorker, TestResourceWorker>()(
    "@dusk/test-db/TestWorker",
) {}

export const readTestWorker = Effect.gen(function* () {
    const workers = inject("duskTestResources");
    const worker = workers?.[process.env.VITEST_POOL_ID ?? ""];
    if (!worker)
        return yield* new TestTargetError({
            message:
                "VITEST_POOL_ID has no assigned database; run the DB global setup first",
        });
    yield* assertTestTarget({
        nodeEnv: process.env.NODE_ENV,
        url: worker.database.url,
        redisUrl: worker.redis?.url,
    });
    return worker;
});

export const workerLayer = Layer.effect(TestWorker, readTestWorker);
