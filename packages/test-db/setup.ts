import { Effect } from "effect";
import { afterAll } from "vitest";

import { resetTimings } from "./reset.ts";
import { readTestWorker } from "./worker.ts";

const worker = Effect.runSync(readTestWorker);
process.env.TEST_DATABASE_URL = worker.database.url;
process.env.DATABASE_URL = worker.database.url;
if (worker.redis) process.env.REDIS_URL = worker.redis.url;

afterAll(() => resetTimings.log());
