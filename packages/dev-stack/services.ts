import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";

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

/** Called under the machine services flock. The data directory is private to this OS user. */
export async function startServices(directory: string) {
    let existing = false;
    try {
        await access(join(directory, "services.json"));
        existing = true;
    } catch {
        /* First start. */
    }
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const postgresDirectory = join(directory, "postgres");
    const redisConfig = join(directory, "valkey.conf");
    if (existing) {
        const services = await readServices(directory);
        if (
            spawnSync("pg_ctl", ["-D", postgresDirectory, "status"], {
                stdio: "ignore",
            }).status !== 0
        )
            await run([
                "pg_ctl",
                "-D",
                postgresDirectory,
                "-l",
                join(directory, "postgres.log"),
                "-w",
                "start",
            ]);
        try {
            await Effect.runPromise(redisCommands(services.redisUrl, [["PING"]]));
        } catch {
            await run(["valkey-server", redisConfig]);
        }
        return;
    }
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
    await run([
        "pg_ctl",
        "-D",
        postgresDirectory,
        "-l",
        join(directory, "postgres.log"),
        "-w",
        "start",
    ]);
    await run(["valkey-server", redisConfig]);
}
