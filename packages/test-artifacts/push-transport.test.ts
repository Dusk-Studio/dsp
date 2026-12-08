import {
    createServer,
    type IncomingMessage,
    type ServerResponse,
} from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

import { pushReport, type PushSnapshot } from "@dusk/test-artifacts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem, Path } from "effect";
import { expect, it, vi } from "vitest";

const metadata = {
    schemaVersion: 1,
    project: "fixture",
    projectName: "Fixture",
    id: "20261201-101500-unit-a1b2",
    startedAt: "2026-12-01T10:15:00Z",
    endedAt: "2026-12-01T10:15:01Z",
    status: "passed",
    source: { sha: "abc", branch: "main", dirty: false, subject: "", author: "" },
    scope: { kind: "unit", groups: [], files: [], command: "pnpm test:unit" },
    modules: [],
    errors: [],
    attachments: [],
    totals: { passed: 0, failed: 0, flaky: 0, skipped: 0 },
};

async function withReceiver(
    count: number,
    handle: (request: IncomingMessage, response: ServerResponse) => Promise<void>,
    check: (submit: () => Promise<PushSnapshot>) => Promise<void>,
) {
    const receiver = createServer((request, response) => {
        void handle(request, response)
            .then(() => {
                if (request.url === "/api/reports" && !response.headersSent) {
                    response.setHeader("content-type", "application/json");
                    response.end(JSON.stringify({ attachments: uploads }));
                }
            })
            .catch((error: unknown) => {
                response.destroy(error instanceof Error ? error : undefined);
            });
    });
    await new Promise<void>((resolve) =>
        receiver.listen(0, "127.0.0.1", resolve),
    );
    const address = receiver.address();
    if (!address || typeof address === "string") throw new Error("Missing port");
    const url = `http://127.0.0.1:${address.port}`;
    const uploads = Array.from({ length: count }, (_, index) => ({
        id: index.toString(16).padStart(64, "0"),
        path: `attachments/${index}.json`,
        contentType: "application/json",
        url: `${url}/storage/${index}`,
    }));
    try {
        await Effect.runPromise(
            Effect.gen(function* () {
                const fs = yield* FileSystem.FileSystem;
                const path = yield* Path.Path;
                const directory = yield* fs.makeTempDirectoryScoped();
                yield* fs.makeDirectory(path.join(directory, "attachments"));
                yield* fs.writeFileString(
                    path.join(directory, "report.json"),
                    JSON.stringify(metadata),
                );
                yield* fs.writeFileString(
                    path.join(directory, "cases.jsonl"),
                    "",
                );
                for (const upload of uploads)
                    yield* fs.writeFileString(
                        path.join(directory, upload.path),
                        "fixture",
                    );
                yield* Effect.promise(() =>
                    check(() =>
                        Effect.runPromise(
                            pushReport(
                                { url, apiKey: "fixture-key" },
                                { directory },
                            ).pipe(Effect.provide(NodeServices.layer)),
                        ),
                    ),
                );
            }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
        );
    } finally {
        vi.useRealTimers();
        receiver.closeAllConnections();
        await new Promise<void>((resolve, reject) =>
            receiver.close((error) => (error ? reject(error) : resolve())),
        );
    }
}

it("submits 128 one-second attachment pairs within 40 seconds with at most four in flight", async () => {
    let inFlight = 0;
    let peak = 0;
    let posts = 0;
    let stored = 0;
    await withReceiver(
        128,
        async (request, response) => {
            request.resume();
            if (request.url === "/api/reports") {
                posts++;
                return;
            }
            if (request.method === "PUT") {
                inFlight++;
                peak = Math.max(peak, inFlight);
                expect(request.headers["x-api-key"]).toBeUndefined();
                // Real elapsed time is the regression: 128 serial pairs exceed the CI budget.
                await sleep(500);
            } else {
                await sleep(500);
                inFlight--;
                stored++;
            }
            response.writeHead(204).end();
        },
        async (submit) => {
            const start = performance.now();
            const snapshot = await submit();
            expect(performance.now() - start).toBeLessThan(40_000);
            expect(snapshot.pendingAttachments).toEqual([]);
        },
    );
    expect(peak).toBe(4);
    expect(inFlight).toBe(0);
    expect(posts).toBe(1);
    expect(stored).toBe(128);
}, 45_000);

it("retries only a PUT that returns 503, without reposting the report or other attachments", async () => {
    const requests: string[] = [];
    let failed = false;
    await withReceiver(
        3,
        async (request, response) => {
            request.resume();
            requests.push(`${request.method} ${request.url}`);
            if (request.url === "/api/reports") return;
            if (request.url === "/storage/1" && !failed) {
                failed = true;
                response.writeHead(503).end("Try again");
            } else response.writeHead(204).end();
        },
        async (submit) => {
            expect((await submit()).pendingAttachments).toEqual([]);
        },
    );
    expect(
        requests.filter((entry) => entry === "POST /api/reports"),
    ).toHaveLength(1);
    expect(requests.filter((entry) => entry === "PUT /storage/1")).toHaveLength(
        2,
    );
    for (const index of [0, 2])
        expect(
            requests.filter((entry) => entry === `PUT /storage/${index}`),
        ).toHaveLength(1);
    expect(requests.filter((entry) => entry.endsWith("/stored"))).toHaveLength(3);
});

it("fails submission with the stage, attachment path and pending count after retries", async () => {
    let puts = 0;
    let posts = 0;
    let stored = 0;
    await withReceiver(
        2,
        async (request, response) => {
            request.resume();
            if (request.url === "/api/reports") {
                posts++;
                return;
            }
            if (request.url === "/storage/1") {
                puts++;
                response.writeHead(503).end("Storage unavailable");
            } else {
                if (request.url?.endsWith("/stored")) stored++;
                response.writeHead(204).end();
            }
        },
        async (submit) => {
            await expect(submit()).rejects.toThrow(
                /1 pending attachment.*attachments\/1.json.*PUT.*503/u,
            );
        },
    );
    expect(puts).toBe(3);
    expect(posts).toBe(1);
    expect(stored).toBe(1);
});

it.each([
    ["report", 30_000],
    ["PUT", 60_000],
    ["stored", 30_000],
    ["error", 30_000],
])(
    "times out a slow %s response body within that operation's deadline",
    async (stage, deadline) => {
        let bodyStarted = false;
        let posts = 0;
        await withReceiver(
            1,
            async (request, response) => {
                request.resume();
                if (request.url === "/api/reports") posts++;
                const stalled =
                    stage === "report" || stage === "error"
                        ? request.url === "/api/reports"
                        : stage === "PUT"
                          ? request.method === "PUT"
                          : request.url?.endsWith("/stored");
                if (stalled) {
                    response.writeHead(stage === "error" ? 503 : 200);
                    response.write(" ");
                    bodyStarted = true;
                } else if (request.url !== "/api/reports")
                    response.writeHead(204).end();
            },
            async (submit) => {
                // Only the operation deadline uses fake time; filesystem and HTTP still use real IO.
                vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
                const result = submit();
                const rejected = expect(result).rejects.toThrow(/timed out/u);
                await vi.waitFor(() => expect(bodyStarted).toBe(true), {
                    interval: 10,
                });
                await vi.advanceTimersByTimeAsync(deadline + 1);
                await rejected;
            },
        );
        expect(posts).toBe(1);
    },
);

it("retries a connection reset during PUT without replaying the report", async () => {
    let posts = 0;
    let puts = 0;
    await withReceiver(
        1,
        async (request, response) => {
            request.resume();
            if (request.url === "/api/reports") {
                posts++;
                return;
            }
            if (request.method === "PUT" && ++puts === 1)
                request.socket.destroy();
            else response.writeHead(204).end();
        },
        async (submit) => {
            expect((await submit()).pendingAttachments).toEqual([]);
        },
    );
    expect(posts).toBe(1);
    expect(puts).toBe(2);
});

it("does not retry a permanent storage rejection", async () => {
    let puts = 0;
    await withReceiver(
        1,
        async (request, response) => {
            request.resume();
            if (request.url === "/api/reports") return;
            puts++;
            response.writeHead(403).end();
        },
        async (submit) => {
            await expect(submit()).rejects.toThrow(
                /1 pending attachment.*attachments\/0.json.*PUT.*403/u,
            );
        },
    );
    expect(puts).toBe(1);
});
