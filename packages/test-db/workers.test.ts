import { randomUUID } from "node:crypto";

import { expect, it } from "vitest";

import { isWorkerDatabaseName, workerDatabaseName } from "./workers.ts";

it.each([false, true])(
    "leaves room for derived names with disposable=%s",
    (disposable) => {
        const template = `dusk_shared_test_${"t".repeat(46)}`;
        const lane = `lane_${"l".repeat(128)}${disposable ? `_${randomUUID().replaceAll("-", "")}` : ""}`;
        for (const worker of [1, 256, Number.MAX_SAFE_INTEGER]) {
            const name = workerDatabaseName(template, lane, worker);
            expect(Buffer.byteLength(name)).toBeLessThanOrEqual(40);
            expect(
                Buffer.byteLength(`${name}_fresh_0123456789abcdef`),
            ).toBeLessThanOrEqual(63);
            expect(isWorkerDatabaseName(name)).toBe(true);
        }
    },
);

it("keeps distinct templates, lanes, runs and workers distinct after shortening", () => {
    const names = new Set<string>();
    for (const template of ["a", "b"]) {
        for (const lane of ["a", "b"]) {
            for (const run of ["", "_run_a", "_run_b"]) {
                for (const worker of [1, 2]) {
                    names.add(
                        workerDatabaseName(
                            `dusk_shared_test_${"t".repeat(40)}${template}`,
                            `${"l".repeat(128)}${lane}${run}`,
                            worker,
                        ),
                    );
                }
            }
        }
    }
    expect(names.size).toBe(24);
});

it("keeps short names readable and recognizes old clones for cleanup", () => {
    expect(workerDatabaseName("app_test", "default", 1)).toBe(
        "app_test_default_w1",
    );
    expect(isWorkerDatabaseName(`app_test_default_${"a".repeat(32)}_w1`)).toBe(
        true,
    );
});
