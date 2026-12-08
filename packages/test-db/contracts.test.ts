import { Effect } from "effect";
import { expect, it } from "vitest";

import { assertTestTarget, createQueryRecorder } from "./index.ts";

it("refuses a PostgreSQL target without an explicit test database name", async () => {
    await expect(
        Effect.runPromise(
            assertTestTarget({
                nodeEnv: "test",
                url: "postgresql://localhost:5432/production",
            }),
        ),
    ).rejects.toMatchObject({
        _tag: "TestTargetError",
        message: expect.stringContaining("explicit test database"),
    });
});

it("counts queries inside the measured operation and returns its value", () => {
    const recorder = createQueryRecorder();
    recorder.logger.logQuery("SELECT 1", []);
    const measurement = recorder.measure(
        Effect.sync(() => {
            recorder.logger.logQuery("SELECT 1", []);
            recorder.logger.logQuery("SELECT 2", []);
            return "result";
        }),
    );
    expect(Effect.runSync(measurement)).toEqual({ value: "result", queries: 2 });
});
