import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { redisCommands } from "@dusk/test-db";
import { Effect } from "effect";
import { expect, it } from "vitest";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
const template = "postgres://localhost:5432/dusk_shared_test";
const probe = `
import { redisCommands } from "@dusk/test-db";
import { Effect } from "effect";
const { TEST_DATABASE_URL, TEST_DB_LANE, REDIS_URL } = process.env;
const url = new URL(REDIS_URL);
if (process.env.TEST_REDIS_URL !== REDIS_URL || TEST_DATABASE_URL !== "${template}" || url.hostname !== "127.0.0.1" || !url.password || url.pathname !== "/1") process.exit(2);
const run = (...commands) => Effect.runPromise(redisCommands(REDIS_URL, commands));
await run(["FLUSHDB"], ["SET", "marker", process.argv[1]]);
console.log(TEST_DB_LANE, url.port);
for await (const chunk of process.stdin) break;
const [marker] = await run(["GET", "marker"]);
process.exit(marker === process.argv[1] ? Number(process.argv[2]) : 3);
`;

function start(marker: string, code: number) {
    const child = spawn(
        process.execPath,
        [
            cli,
            "test",
            process.execPath,
            "--input-type=module",
            "-e",
            probe,
            marker,
            String(code),
        ],
        {
            cwd: import.meta.dirname,
            env: {
                ...process.env,
                TEST_DATABASE_URL: template,
                REDIS_URL: "invalid",
                TEST_REDIS_URL: "invalid",
                TEST_DB_LANE: "shared",
            },
        },
    );
    const closed = once(child, "close");
    const lines = createInterface({ input: child.stdout });
    return {
        async ready() {
            for await (const line of lines) {
                const [lane, port] = line.split(" ");
                expect(lane).toMatch(/^[a-z0-9_]{1,8}$/);
                expect(lane).not.toBe("shared");
                expect(port).toMatch(/^\d+$/);
                const url = `redis://127.0.0.1:${port}/1`;
                await expect(
                    Effect.runPromise(redisCommands(url, [["PING"]])),
                ).rejects.toMatchObject({ refused: true });
                return { lane, url };
            }
            throw new Error("Test command exited before ready");
        },
        interrupt() {
            child.kill("SIGTERM");
            return closed;
        },
        finish() {
            child.stdin.end();
            return closed;
        },
    };
}

// CI service containers do not install the local Valkey binary on the host.
const localTest = it.skipIf(spawnSync("valkey-server", ["--version"]).error);
localTest(
    "isolates concurrent FLUSHDBs and stops both servers even on command failure",
    async () => {
        const first = start("first marker", 0);
        try {
            const one = await first.ready();
            const second = start("second marker", 23);
            try {
                const two = await second.ready();
                expect(two.lane).not.toBe(one.lane);
                expect(two.url).not.toBe(one.url);
                expect(await second.finish()).toEqual([23, null]);
                expect(await first.finish()).toEqual([0, null]);
                for (const { url } of [one, two])
                    await expect(
                        Effect.runPromise(redisCommands(url, [["PING"]])),
                    ).rejects.toMatchObject({
                        phase: "connect",
                        message: "Redis socket failed",
                    });
            } finally {
                await second.finish();
            }
        } finally {
            await first.finish();
        }
    },
);

localTest("stops a running job and Valkey on SIGTERM", async () => {
    const job = start("interrupted", 0);
    try {
        const { url } = await job.ready();
        expect(await job.interrupt()).toEqual([143, null]);
        await expect(
            Effect.runPromise(redisCommands(url, [["PING"]])),
        ).rejects.toMatchObject({
            phase: "connect",
            message: "Redis socket failed",
        });
    } finally {
        await job.finish();
    }
});
