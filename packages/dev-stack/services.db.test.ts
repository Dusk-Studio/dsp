import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { redisCommands } from "@dusk/test-db";
import { Effect } from "effect";
import { Client } from "pg";
import { expect, it } from "vitest";

import { readServices } from "./services.ts";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
const binaries = ["initdb", "pg_ctl", "valkey-server"];
const local = binaries.every(
    (name) => spawnSync(name, ["--version"]).status === 0,
);
const systemd =
    spawnSync("systemctl", ["--user", "show", "-p", "Version"]).status === 0;

async function probe(directory: string) {
    const { databaseUrl, redisUrl } = await readServices(directory);
    const client = new Client({ connectionString: databaseUrl });
    await client.connect();
    try {
        expect((await client.query("SELECT 1 AS ok")).rows).toEqual([{ ok: 1 }]);
        expect(
            await Effect.runPromise(redisCommands(redisUrl, [["PING"]])),
        ).toEqual(["PONG"]);
    } finally {
        await client.end();
    }
}

it.skipIf(!local || !systemd)(
    "keeps both services outside the caller scope until the last worktree releases its lock",
    async () => {
        using cache = mkdtempDisposableSync(join(tmpdir(), "dsp-services-"));
        const directory = join(cache.path, "dsp-dev", "services");
        const options = { env: { ...process.env, XDG_CACHE_HOME: cache.path } };
        const stop = [process.execPath, cli, "stop-services"];
        const scope = "dsp-stack-" + process.pid + ".scope";
        const pids = () =>
            ["postgres/postmaster.pid", "valkey.pid"].map((file) =>
                Number(
                    readFileSync(join(directory, file), "utf8").split("\n")[0],
                ),
            );
        try {
            execFileSync(
                "systemd-run",
                [
                    "--user",
                    "--scope",
                    "--collect",
                    "--unit=" + scope,
                    process.execPath,
                    cli,
                    "services",
                ],
                options,
            );
            expect(
                spawnSync("systemctl", ["--user", "is-active", scope]).status,
            ).not.toBe(0);
            const first = pids();
            for (const pid of first)
                expect(readFileSync("/proc/" + pid + "/cgroup", "utf8")).toMatch(
                    /\/dsp-dev-(postgres|valkey)-[a-f0-9]+\.service/,
                );
            execFileSync(process.execPath, [cli, "services"], options);
            expect(pids()).toEqual(first);
            execFileSync(
                "flock",
                [join(cache.path, "dsp-dev/lanes/starting.lock"), ...stop],
                options,
            );
            await probe(directory);
            execFileSync(process.execPath, [cli, "stop-services"], options);
            for (const pid of first) expect(() => process.kill(pid, 0)).toThrow();
            execFileSync(process.execPath, [cli, "services"], options);
            await probe(directory);
        } finally {
            execFileSync(process.execPath, [cli, "stop-services"], options);
        }
    },
);

it.skipIf(!local)("starts directly without a user systemd bus", async () => {
    using cache = mkdtempDisposableSync(join(tmpdir(), "dsp-fallback-"));
    const directory = join(cache.path, "dsp-dev", "services");
    const env = {
        ...process.env,
        XDG_CACHE_HOME: cache.path,
        XDG_RUNTIME_DIR: cache.path,
        DBUS_SESSION_BUS_ADDRESS: "unix:path=" + join(cache.path, "missing"),
    };
    try {
        execFileSync(process.execPath, [cli, "services"], {
            env,
            stdio: "ignore",
        });
        await probe(directory);
    } finally {
        spawnSync("pg_ctl", ["-D", join(directory, "postgres"), "-w", "stop"]);
        const pid = Number(readFileSync(join(directory, "valkey.pid"), "utf8"));
        if (pid > 1) process.kill(pid, "SIGTERM");
    }
});
