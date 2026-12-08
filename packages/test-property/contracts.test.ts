import { Effect } from "effect";
import { afterEach, expect, it, vi } from "vitest";

import { checkProperty, fc } from "./index.ts";
import { probe } from "./probe.ts";

afterEach(() => vi.unstubAllEnvs());

const propertyTitle =
    "prints the counterexample and replays the property (seed and path)";

it(propertyTitle, async () => {
    vi.stubEnv("TEST_PROPERTY_SEED", undefined);
    vi.stubEnv("TEST_PROPERTY_PATH", undefined);
    vi.stubEnv("TEST_PROPERTY_RUNS", undefined);
    const visited: number[] = [];
    const options = {
        arbitrary: fc.integer({ min: 0, max: 1_000 }),
        predicate: (value: number) =>
            Effect.sync(() => {
                visited.push(value);
                return value < 10;
            }),
        seed: 4242,
        numRuns: 20,
        replay: {
            command: "pnpm test:unit",
            file: "contracts.test.ts",
            test: propertyTitle,
        },
    };
    const failure = await Effect.runPromise(Effect.flip(checkProperty(options)));
    if (failure._tag !== "PropertyFailed") throw failure;
    expect(failure.message).toMatch(
        /Property failed with seed 4242\. Counterexample: \[10\]/,
    );
    expect(failure.message).toContain(
        "pnpm test:unit 'contracts.test.ts' -t '^prints the counterexample and replays the property \\(seed and path\\)$'",
    );

    const replay =
        /TEST_PROPERTY_SEED=(-?\d+) TEST_PROPERTY_PATH='([^']+)' TEST_PROPERTY_RUNS=(\d+)/.exec(
            failure.message,
        );
    if (replay === null) throw new Error("Missing replay environment");
    vi.stubEnv("TEST_PROPERTY_SEED", replay[1]);
    vi.stubEnv("TEST_PROPERTY_PATH", replay[2]);
    vi.stubEnv("TEST_PROPERTY_RUNS", replay[3]);
    const initialExecutions = visited.length;
    visited.length = 0;
    const rerun = await Effect.runPromise(
        Effect.flip(checkProperty({ ...options, seed: -1 })),
    );
    expect(rerun.message).toMatch(/seed 4242\. Counterexample: \[10\]/);
    expect(visited[0]).toBe(10);
    expect(visited.length).toBeLessThan(initialExecutions);
});

const probeTitle = "reports the failing generated probe row and replay command";

it(probeTitle, async () => {
    vi.stubEnv("TEST_PROPERTY_SEED", undefined);
    let writes = 0;
    await expect(
        Effect.runPromise(
            probe({
                cases: [
                    {
                        name: "anonymous write",
                        credentialCategory: "absent",
                        payloadCategory: "generated",
                        generated: true,
                    },
                ],
                payloads: {
                    arbitrary: fc.constant("request data"),
                    seed: 21,
                    count: 1,
                },
                request: () =>
                    Effect.sync(() => {
                        writes++;
                        return { status: 403, value: null };
                    }),
                expect: (response) => Effect.succeed(response.status === 403),
                observe: () => Effect.sync(() => writes),
                replay: {
                    command: "pnpm test:unit",
                    file: "contracts.test.ts",
                    test: probeTitle,
                },
            }),
        ),
    ).rejects.toMatchObject({
        _tag: "ProbeFailed",
        message:
            "Probe failed with seed 21. Counterexample: anonymous write (absent/generated, payload 0) [state]. Replay: TEST_PROPERTY_SEED=21 pnpm test:unit 'contracts.test.ts' -t '^reports the failing generated probe row and replay command$'",
    });
});
