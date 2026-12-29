import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
    existsSync,
    mkdirSync,
    mkdtempDisposableSync,
    readFileSync,
    writeFileSync,
} from "node:fs";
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

it.skipIf(!local)(
    "stops idle daemons and clears stale PIDs without a user systemd bus",
    async () => {
        using cache = mkdtempDisposableSync(join(tmpdir(), "dsp-fallback-"));
        const directory = join(cache.path, "dsp-dev", "services");
        const env = {
            ...process.env,
            XDG_CACHE_HOME: cache.path,
            XDG_RUNTIME_DIR: cache.path,
            DBUS_SESSION_BUS_ADDRESS: "unix:path=" + join(cache.path, "missing"),
        };
        const options = { env, stdio: "ignore" } as const;
        const stop = [process.execPath, cli, "stop-services"];
        const files = [
            join(directory, "postgres/postmaster.pid"),
            join(directory, "valkey.pid"),
        ];
        try {
            execFileSync(process.execPath, [cli, "services"], options);
            const records = files.map((file) => readFileSync(file, "utf8"));
            execFileSync(
                "flock",
                [join(cache.path, "dsp-dev/lanes/starting.lock"), ...stop],
                options,
            );
            await probe(directory);

            execFileSync(process.execPath, [cli, "stop-services"], options);
            for (const record of records) {
                const pid = Number(record.split("\n")[0]);
                expect(existsSync(`/proc/${pid}/exe`)).toBe(false);
            }
            for (const file of files) expect(existsSync(file)).toBe(false);

            for (const [index, file] of files.entries())
                writeFileSync(file, records[index] ?? "");
            execFileSync(process.execPath, [cli, "stop-services"], options);
            for (const file of files) expect(existsSync(file)).toBe(false);
            execFileSync(process.execPath, [cli, "services"], options);
            await probe(directory);
        } finally {
            execFileSync(process.execPath, [cli, "stop-services"], options);
        }
    },
);

it("refuses a Valkey PID reused by another process in the same directory", () => {
    using cache = mkdtempDisposableSync(join(tmpdir(), "dsp-stale-"));
    const directory = join(cache.path, "dsp-dev", "services");
    mkdirSync(directory, { recursive: true });
    using child = spawn("sleep", ["30"], { cwd: directory });
    if (!child.pid) throw new Error("Could not start sleep");
    writeFileSync(join(directory, "valkey.pid"), String(child.pid));
    const result = spawnSync(process.execPath, [cli, "stop-services"], {
        env: { ...process.env, XDG_CACHE_HOME: cache.path },
        encoding: "utf8",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("refused an unrelated PID");
    expect(process.kill(child.pid, 0)).toBe(true);
});

it("clears both pidfiles when Valkey exits before its parent collects the paperwork", async () => {
    using cache = mkdtempDisposableSync(join(tmpdir(), "dsp-zombie-"));
    const directory = join(cache.path, "dsp-dev", "services");
    mkdirSync(join(directory, "postgres"), { recursive: true });
    const valkey = join(directory, "valkey.pid");
    const postgres = join(directory, "postgres/postmaster.pid");
    using child = spawn(
        process.execPath,
        [
            "-e",
            `require("node:fs").writeFileSync("/proc/self/comm", "valkey-server");
             setInterval(() => {}, 30000);
             console.log("ready");`,
        ],
        { cwd: directory },
    );
    await once(child.stdout, "data");
    writeFileSync(valkey, String(child.pid));
    writeFileSync(postgres, "2147483647");
    // A synchronous parent can't reap its child until the very command waiting for it returns.
    const result = spawnSync(process.execPath, [cli, "stop-services"], {
        env: { ...process.env, XDG_CACHE_HOME: cache.path },
        encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(valkey)).toBe(false);
    expect(existsSync(postgres)).toBe(false);
});
