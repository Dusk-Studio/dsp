import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:os";
import { createInterface } from "node:readline";
import { setTimeout } from "node:timers/promises";

import { redisCommands } from "@dusk/test-db";
import { Effect } from "effect";

import { freePort } from "./services.ts";
import { stopChild } from "./supervisor.ts";

async function startValkey(signal: AbortSignal) {
    // Another listener may win the port after freePort closes. Wait for our own
    // server's bind before sending credentials, and retry with a fresh port.
    for (let attempt = 0; attempt < 5; attempt++) {
        const port = await freePort();
        signal.throwIfAborted();
        const password = randomBytes(32).toString("hex");
        const url = `redis://:${password}@127.0.0.1:${port}/1`;
        const server = spawn(
            "setpriv",
            ["--pdeathsig", "KILL", "valkey-server", "-"],
            {
                env: { PATH: process.env.PATH },
                stdio: ["pipe", "pipe", "ignore"],
            },
        );
        const exited = once(server, "close").catch(() => undefined);
        server.stdin.on("error", () => {});
        server.stdin.end(
            [
                "bind 127.0.0.1",
                `port ${port}`,
                `requirepass ${password}`,
                "databases 256",
                'save ""',
                "appendonly no",
                // Never load a dump from the product's working directory.
                `dbfilename ${randomBytes(16).toString("hex")}.rdb`,
                "",
            ].join("\n"),
        );
        const ready = new Promise<boolean>((resolve) => {
            createInterface({ input: server.stdout }).on("line", (line) => {
                if (line.includes("Ready to accept connections")) resolve(true);
            });
        });
        const stop = async () => {
            server.kill("SIGKILL");
            await exited;
        };
        try {
            if (
                await Promise.race([
                    ready,
                    exited.then(() => false),
                    setTimeout(5000, false, { ref: false, signal }),
                ])
            ) {
                await Effect.runPromise(redisCommands(url, [["PING"]]), {
                    signal,
                });
                return { url, stop, exited };
            }
        } catch (error) {
            await stop();
            throw error;
        }
        await stop();
    }
    throw new Error("Valkey startup failed");
}

export async function testCommand([command, ...args]: string[]): Promise<number> {
    if (!command) throw new Error("Usage: dsp-dev test <command> [args...]");
    const controller = new AbortController();
    const { signal } = controller;
    const interrupt = (name: NodeJS.Signals) =>
        controller.abort(128 + constants.signals[name]);
    process.on("SIGTERM", interrupt);
    process.on("SIGINT", interrupt);
    process.on("SIGHUP", interrupt);
    try {
        const redis = await startValkey(signal);
        try {
            signal.throwIfAborted();
            const child = spawn(command, args, {
                detached: true,
                stdio: "inherit",
                env: {
                    ...process.env,
                    TEST_DB_LANE: randomBytes(4).toString("hex"),
                    REDIS_URL: redis.url,
                    TEST_REDIS_URL: redis.url,
                },
            });
            try {
                await Promise.race([
                    once(child, "exit", { signal }),
                    redis.exited.then(() => {
                        throw new Error("Valkey stopped");
                    }),
                ]);
                return (
                    child.exitCode ??
                    (child.signalCode
                        ? 128 + constants.signals[child.signalCode]
                        : 1)
                );
            } finally {
                await stopChild(child);
            }
        } finally {
            await redis.stop();
        }
    } catch {
        if (signal.aborted && typeof signal.reason === "number")
            return signal.reason;
        throw new Error(
            "Test command failed to run. Check setpriv, valkey-server and the command.",
        );
    } finally {
        process.off("SIGTERM", interrupt);
        process.off("SIGINT", interrupt);
        process.off("SIGHUP", interrupt);
    }
}
