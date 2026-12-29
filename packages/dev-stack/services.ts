import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
    access,
    appendFile,
    mkdir,
    open,
    readdir,
    readFile,
    realpath,
    rm,
    writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";

import { redisCommands } from "@dusk/test-db";
import { Schema } from "effect";
import { Effect } from "effect";

import { run, writePrivateJson } from "./index.ts";

const serviceSchema = Schema.Struct({
    databaseUrl: Schema.String,
    redisUrl: Schema.String,
    databasePrefix: Schema.String,
});
export const readServices = async (directory: string) =>
    Schema.decodeUnknownSync(serviceSchema)(
        JSON.parse(await readFile(join(directory, "services.json"), "utf8")),
    );

export async function freePort() {
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No TCP port");
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return address.port;
}

function unitName(directory: string, server: string) {
    const prefix = "dsp-dev-" + server;
    if (directory === join(homedir(), ".cache", "dsp-dev", "services"))
        return prefix;
    // A custom cache owns a distinct data directory and must never stop another pair.
    return (
        prefix +
        "-" +
        createHash("sha256").update(directory).digest("hex").slice(0, 12)
    );
}

function hasManager() {
    return (
        spawnSync("systemctl", ["--user", "show", "--property=Version"], {
            stdio: "ignore",
        }).status === 0
    );
}

function loaded(unit: string) {
    return (
        spawnSync(
            "systemctl",
            [
                "--user",
                "show",
                "--property=LoadState",
                "--value",
                unit + ".service",
            ],
            { encoding: "utf8" },
        ).stdout?.trim() === "loaded"
    );
}

export async function manageServices(
    cache: string,
    action: "start" | "stop" | "stop-units",
) {
    // flock locks the shared open file description until this handle closes.
    await using lock = await open(join(cache, "services.lock"), "a", 0o600);
    if (
        spawnSync("flock", ["-x", "3"], {
            stdio: ["ignore", "ignore", "inherit", lock.fd],
        }).status !== 0
    )
        throw new Error("Local services lock failed");
    const directory = join(cache, "services");
    if (action === "start") return await startServices(directory);

    const managed = hasManager();
    if (!managed && action === "stop-units") return;
    // The supervisor socket closes just before its parent releases the lane lock.
    // A concurrent up takes that lock before requesting the services lock.
    const registry = join(cache, "lanes");
    for (const name of await readdir(registry)) {
        if (
            name.endsWith(".lock") &&
            spawnSync("flock", ["-w", "1", join(registry, name), "true"])
                .status !== 0
        )
            return;
    }
    for (const server of ["valkey", "postgres"]) {
        const unit = unitName(directory, server);
        if (managed && loaded(unit)) {
            await run(["systemctl", "--user", "stop", unit]);
        } else if (action === "stop") {
            if (server === "postgres")
                await stopDaemon(
                    join(directory, "postgres"),
                    "postmaster.pid",
                    "postgres",
                    "SIGINT",
                );
            else
                await stopDaemon(
                    directory,
                    "valkey.pid",
                    "valkey-server",
                    "SIGTERM",
                );
        }
    }
}

async function stopDaemon(
    directory: string,
    file: string,
    command: string,
    signal: NodeJS.Signals,
) {
    const path = join(directory, file);
    const contents = await readFile(path, "utf8").catch(
        (error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
        },
    );
    if (contents === undefined) return;
    const first = contents.split("\n")[0] ?? "";
    const pid = Number(first);
    if (!/^[1-9]\d*$/.test(first) || pid <= 1 || pid > 2147483647)
        throw new Error("Local services found an invalid PID in " + file);

    // A stale PID can belong to another worktree or an unrelated process.
    try {
        const proc = "/proc/" + pid;
        if (
            (await realpath(proc + "/cwd")) !== (await realpath(directory)) ||
            (await readFile(proc + "/comm", "utf8")).trim() !== command
        )
            throw new Error("Local services refused an unrelated PID in " + file);
        process.kill(pid, signal);
        for (let attempt = 0; ; attempt++) {
            // Signal zero certifies that a corpse still has a number. Postgres can stop before PID 1 buries it.
            const status = await readFile(proc + "/status", "utf8");
            if (/^State:\s+Z/m.test(status)) break;
            if (attempt >= 100)
                throw new Error("Local services timed out stopping " + command);
            await setTimeout(100);
        }
    } catch (error) {
        if (
            !(
                error instanceof Error &&
                "code" in error &&
                (error.code === "ESRCH" || error.code === "ENOENT")
            )
        )
            throw error;
    }
    await rm(path, { force: true });
}

/** Called under the machine services flock. The data directory is private to this OS user. */
async function startServices(directory: string) {
    const postgresDirectory = join(directory, "postgres");
    const redisConfig = join(directory, "valkey.conf");
    try {
        await access(join(directory, "services.json"));
    } catch {
        await initialize(directory, postgresDirectory, redisConfig);
    }
    const managed = hasManager();
    async function launch(server: string, pid: string, command: string[]) {
        if (!managed) return run(command);
        const unit = unitName(directory, server);
        if (loaded(unit)) return run(["systemctl", "--user", "start", unit]);
        // Both launchers fork. Let the server handle shutdown before killing stragglers.
        await run([
            "systemd-run",
            "--user",
            "--collect",
            "--unit=" + unit,
            "--service-type=forking",
            "--property=PIDFile=" + pid,
            "--property=KillMode=mixed",
            ...(server === "postgres" ? ["--property=KillSignal=SIGINT"] : []),
            ...command,
        ]);
    }
    const services = await readServices(directory);
    if (
        spawnSync("pg_ctl", ["-D", postgresDirectory, "status"], {
            stdio: "ignore",
        }).status !== 0
    )
        await launch("postgres", join(postgresDirectory, "postmaster.pid"), [
            "pg_ctl",
            "-D",
            postgresDirectory,
            "-l",
            join(directory, "postgres.log"),
            "-w",
            "start",
        ]);
    const ping = () =>
        Effect.runPromise(redisCommands(services.redisUrl, [["PING"]]));
    try {
        await ping();
    } catch {
        await launch("valkey", join(directory, "valkey.pid"), [
            "valkey-server",
            redisConfig,
        ]);
        for (let attempt = 0; ; attempt++) {
            try {
                await ping();
                return;
            } catch (error) {
                if (attempt >= 50) throw error;
                await setTimeout(100);
            }
        }
    }
}

async function initialize(
    directory: string,
    postgresDirectory: string,
    redisConfig: string,
) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const passwordFile = join(directory, "postgres-password");
    const password = randomBytes(32).toString("hex");
    const redisPassword = randomBytes(32).toString("hex");
    const postgresPort = await freePort();
    const redisPort = await freePort();
    await writeFile(passwordFile, password, { mode: 0o600 });
    await run([
        "initdb",
        "-D",
        postgresDirectory,
        "-U",
        "dspdev",
        "--auth-local=trust",
        "--auth-host=scram-sha-256",
        `--pwfile=${passwordFile}`,
        "--no-locale",
        "--encoding=UTF8",
    ]);
    await appendFile(
        join(postgresDirectory, "postgresql.conf"),
        `\nfsync = off\nsynchronous_commit = off\nfull_page_writes = off\nlisten_addresses = '127.0.0.1'\nport = ${postgresPort}\nunix_socket_directories = '${directory.replaceAll("'", "''")}'\n`,
    );
    await writeFile(
        redisConfig,
        [
            "bind 127.0.0.1",
            `port ${redisPort}`,
            "daemonize yes",
            "databases 256",
            `requirepass ${redisPassword}`,
            `dir ${directory}`,
            `pidfile ${join(directory, "valkey.pid")}`,
            `logfile ${join(directory, "valkey.log")}`,
            'save ""',
            "appendonly no",
            "",
        ].join("\n"),
        { mode: 0o600 },
    );
    await writePrivateJson(join(directory, "services.json"), {
        databaseUrl: `postgresql://dspdev:${password}@127.0.0.1:${postgresPort}/postgres`,
        redisUrl: `redis://:${redisPassword}@127.0.0.1:${redisPort}/1`,
        databasePrefix: "dsp_dev",
    });
}
