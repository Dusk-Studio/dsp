import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, unlink } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { redisCommands } from "@dusk/test-db";
import { devDatabase, devRedisCapacity } from "@dusk/test-db/dev";
import { Effect } from "effect";
import { Client } from "pg";

import { type DevLane, type DevStackConfig, writePrivateJson } from "./index.ts";
import { sourceHash, worktreeId } from "./state.ts";

async function reserve(
    config: DevStackConfig,
    databaseUrl: string,
    slots: number,
) {
    const client = new Client({ connectionString: databaseUrl });
    client.on("error", () => {});
    await client.connect();
    try {
        const offset = parseInt(await worktreeId(process.cwd()), 16) % slots;
        for (let attempt = 0; attempt < slots; attempt++) {
            const slot = (offset + attempt) % slots;
            const { rows } = await client.query<{ locked: boolean }>(
                "SELECT pg_try_advisory_lock(hashtext('dusk-dev-slot'), $1) AS locked",
                [slot],
            );
            if (rows[0]?.locked !== true) continue;
            const ports = Object.fromEntries(
                config.ports.map((name, index) => [
                    name,
                    20000 + slot * 32 + index,
                ]),
            );
            const sockets = [];
            try {
                for (const port of Object.values(ports)) {
                    const server = createServer();
                    sockets.push(server);
                    await new Promise<void>((resolve, reject) => {
                        server.once("error", reject);
                        server.listen(port, "127.0.0.1", resolve);
                    });
                }
                return { client, slot, ports };
            } catch {
                await client.query(
                    "SELECT pg_advisory_unlock(hashtext('dusk-dev-slot'), $1)",
                    [slot],
                );
            } finally {
                await Promise.all(
                    sockets.map(
                        (server) =>
                            new Promise<void>((done) =>
                                server.close(() => done()),
                            ),
                    ),
                );
            }
        }
        throw new Error("No dev slots free (32 slots, up to 16 ports each)");
    } catch (error) {
        await client.end();
        throw error;
    }
}

async function ready(url: string, stopped: () => boolean) {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline && !stopped()) {
        try {
            const response = await fetch(url, {
                signal: AbortSignal.timeout(2000),
                redirect: "manual",
            });
            await response.body?.cancel();
            if (response.status >= 200 && response.status < 400) return;
        } catch {
            /* The process is still starting. */
        }
        await setTimeout(200);
    }
    throw new Error("Dev process did not become ready");
}

export async function stopChild(child: ChildProcess) {
    if (!child.pid) return;
    const pid = child.pid;
    const exited =
        child.exitCode !== null || child.signalCode !== null
            ? Promise.resolve()
            : new Promise<void>((done) => child.once("exit", () => done()));
    try {
        process.kill(-pid, "SIGTERM");
    } catch {
        return;
    }
    await Promise.race([exited, setTimeout(5000, undefined, { ref: false })]);
    // The leader may exit before a descendant; always finish the owned group.
    try {
        process.kill(-pid, "SIGKILL");
    } catch {
        /* Already gone. */
    }
    await exited;
}

export async function supervise(
    config: DevStackConfig,
    services: { databaseUrl: string; redisUrl: string; databasePrefix: string },
    registry: string,
) {
    const id = await worktreeId(process.cwd());
    const directory = join(process.cwd(), ".dev-stack");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const controlPath = join(registry, `${id}.sock`);
    let status = "starting";
    let urls: Record<string, string> = {};
    let stopped = false;
    let finish: () => void = () => {};
    const stop = new Promise<void>((resolve) => {
        finish = resolve;
    });
    const requestStop = () => {
        stopped = true;
        finish();
    };
    process.on("SIGTERM", requestStop);
    process.on("SIGINT", requestStop);
    const control = createServer((socket) => {
        socket.once("data", (input) => {
            if (input.toString() === "stop") requestStop();
            socket.end(
                JSON.stringify({
                    status,
                    id,
                    project: config.project,
                    managed: !config.services,
                    root: process.cwd(),
                    urls,
                }),
            );
        });
    });
    // A worktree lock is held by the flock parent for the entire supervisor lifetime.
    await unlink(controlPath).catch(() => {});
    await new Promise<void>((resolve, reject) => {
        control.once("error", reject);
        control.listen(controlPath, resolve);
    });
    const children: ChildProcess[] = [];
    try {
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const capacity = yield* devRedisCapacity(services.redisUrl);
                    const slots = Math.min(32, capacity.count - capacity.base);
                    if (slots < 6)
                        throw new Error(
                            "Dev stacks require at least six dedicated Redis databases",
                        );
                    const reservation = yield* Effect.acquireRelease(
                        Effect.tryPromise(() =>
                            reserve(config, services.databaseUrl, slots),
                        ),
                        ({ client }) => Effect.promise(() => client.end()),
                    );
                    reservation.client.on("error", requestStop);
                    reservation.client.on("end", requestStop);
                    const prefix = `${services.databasePrefix}_${config.project.replaceAll("-", "_")}`;
                    const version = yield* Effect.tryPromise(() =>
                        sourceHash(config.templateSources),
                    );
                    const template = `${prefix}_${version}`;
                    const databaseUrl = yield* devDatabase({
                        url: services.databaseUrl,
                        template,
                        name: `${prefix}_${id}`,
                        prepare: config.prepare,
                    });
                    const redis = new URL(services.redisUrl);
                    redis.pathname = `/${reservation.slot + capacity.base}`;
                    const redisUrl = redis.href;
                    yield* Effect.acquireRelease(
                        redisCommands(redisUrl, [["FLUSHDB"]]),
                        () =>
                            redisCommands(redisUrl, [["FLUSHDB"]]).pipe(
                                Effect.orDie,
                            ),
                    );
                    const lane: DevLane = {
                        id,
                        directory,
                        ports: reservation.ports,
                        urls: Object.fromEntries(
                            Object.entries(reservation.ports).map(
                                ([name, port]) => [
                                    name,
                                    `http://127.0.0.1:${port}`,
                                ],
                            ),
                        ),
                        databaseUrl,
                        redisUrl,
                        credential: {
                            email: `dev-${id}@example.test`,
                            password: randomBytes(32).toString("hex"),
                            data: {},
                        },
                    };
                    const environment = {
                        ...config.env(lane),
                        DATABASE_URL: databaseUrl,
                        REDIS_URL: redisUrl,
                    };
                    urls = lane.urls;
                    yield* Effect.addFinalizer(() =>
                        Effect.promise(async () => {
                            await Promise.all(children.map(stopChild));
                            await unlink(join(directory, "state.json")).catch(
                                () => {},
                            );
                            await unlink(join(directory, "browser.json")).catch(
                                () => {},
                            );
                        }),
                    );
                    yield* Effect.tryPromise(async () => {
                        await writePrivateJson(
                            join(directory, "state.json"),
                            lane,
                        );
                        for (const definition of config.processes(lane)) {
                            if (stopped) throw new Error("Dev startup stopped");
                            const [command, ...args] = definition.command;
                            if (!command)
                                throw new Error("Empty dev process command");
                            const child = spawn(
                                process.execPath,
                                [
                                    fileURLToPath(
                                        new URL("./process.ts", import.meta.url),
                                    ),
                                    command,
                                    ...args,
                                ],
                                {
                                    env: { ...process.env, ...environment },
                                    stdio: [
                                        "ignore",
                                        "inherit",
                                        "inherit",
                                        "ipc",
                                    ],
                                    detached: true,
                                },
                            );
                            children.push(child);
                            child.once("error", requestStop);
                            child.once("exit", requestStop);
                            await ready(definition.ready, () => stopped);
                        }
                        if (stopped)
                            throw new Error("Dev process exited during startup");
                        await config.seed(lane);
                        await writePrivateJson(
                            join(directory, "state.json"),
                            lane,
                        );
                        status = "ready";
                        await stop;
                    });
                }),
            ),
        );
    } finally {
        await Promise.all(children.map(stopChild));
        await new Promise<void>((resolve) => control.close(() => resolve()));
        await unlink(controlPath).catch(() => {});
        process.off("SIGTERM", requestStop);
        process.off("SIGINT", requestStop);
    }
}
