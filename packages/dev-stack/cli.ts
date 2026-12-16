#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { chmod, mkdir, open, readdir, realpath } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import { type DevStackConfig } from "./index.ts";
import { readServices, startServices } from "./services.ts";
import { readLane, worktreeId } from "./state.ts";
import { supervise } from "./supervisor.ts";
import { testCommand } from "./test-command.ts";

function isConfig(input: unknown): input is DevStackConfig {
    return (
        typeof input === "object" &&
        input !== null &&
        "project" in input &&
        typeof input.project === "string" &&
        /^[a-z][a-z0-9_-]{0,15}$/.test(input.project) &&
        "ports" in input &&
        Array.isArray(input.ports) &&
        input.ports.length > 0 &&
        input.ports.length <= 16 &&
        input.ports.every(
            (port: unknown) =>
                typeof port === "string" && /^[a-z][a-z0-9_]*$/.test(port),
        ) &&
        new Set(input.ports).size === input.ports.length &&
        "templateSources" in input &&
        Array.isArray(input.templateSources) &&
        input.templateSources.length > 0 &&
        input.templateSources.every(
            (source: unknown) => typeof source === "string",
        ) &&
        "env" in input &&
        typeof input.env === "function" &&
        "processes" in input &&
        typeof input.processes === "function" &&
        "prepare" in input &&
        typeof input.prepare === "function" &&
        "seed" in input &&
        typeof input.seed === "function" &&
        "login" in input &&
        typeof input.login === "function"
    );
}

async function control(path: string, command: string) {
    return new Promise<string>((resolve, reject) => {
        const socket = connect(path);
        let result = "";
        socket.setTimeout(2000, () =>
            socket.destroy(new Error("Supervisor timed out")),
        );
        socket.once("error", reject);
        socket.once("connect", () => socket.write(command));
        socket.on("data", (data) => {
            result += data.toString();
        });
        socket.once("end", () => resolve(result));
    });
}

async function main() {
    const action = process.argv[2];
    if (action === "test") {
        process.exitCode = await testCommand(process.argv.slice(3));
        return;
    }
    const configPath = resolve(process.argv[3] ?? "dev.config.ts");
    const cache = join(
        process.env.XDG_CACHE_HOME || join(homedir(), ".cache"),
        "dsp-dev",
    );
    const registry = join(cache, "lanes");
    await mkdir(registry, { recursive: true, mode: 0o700 });
    const script = fileURLToPath(import.meta.url);
    if (action === "services") {
        await startServices(join(cache, "services"));
        return;
    }
    if (action === "ls") {
        for (const name of (await readdir(registry)).filter((name) =>
            name.endsWith(".sock"),
        )) {
            try {
                console.log(await control(join(registry, name), "status"));
            } catch {
                /* Stale socket. */
            }
        }
        return;
    }
    const root = await realpath(process.cwd());
    const id = await worktreeId(root);
    const socket = join(registry, `${id}.sock`);
    if (action === "down") {
        try {
            await control(socket, "stop");
        } catch {
            console.log("No dev lane running");
            return;
        }
        for (let i = 0; i < 150; i++) {
            try {
                await control(socket, "status");
            } catch {
                console.log("Dev lane stopped; database dropped");
                return;
            }
            await setTimeout(200);
        }
        throw new Error("Dev lane teardown timed out");
    }
    const loaded: unknown = await import(pathToFileURL(configPath).href);
    if (
        typeof loaded !== "object" ||
        loaded === null ||
        !("default" in loaded) ||
        !isConfig(loaded.default)
    )
        throw new Error("Invalid dev.config.ts");
    const config = loaded.default;
    if (action === "login") {
        const status = await control(socket, "status");
        if (!status.includes('"status":"ready"'))
            throw new Error("Run dev:up first");
        await config.login(await readLane(join(root, ".dev-stack")));
        console.log(join(root, ".dev-stack", "browser.json"));
        return;
    }
    if (action === "supervise") {
        await supervise(
            config,
            config.services ?? (await readServices(join(cache, "services"))),
            registry,
        );
        return;
    }
    if (action !== "up")
        throw new Error("Usage: dsp-dev up|down|ls|login [dev.config.ts]");
    if (
        spawnSync("git", ["check-ignore", "-q", ".dev-stack/state.json"])
            .status !== 0
    )
        throw new Error(
            "Add .dev-stack/ to the product .gitignore before dev:up",
        );
    try {
        const status = await control(socket, "status");
        if (status.includes('"status":"ready"')) {
            await printUrls(root);
            return;
        }
    } catch {
        /* Start or wait for this worktree's supervisor. */
    }
    const directory = join(root, ".dev-stack");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const logPath = join(directory, "supervisor.log");
    const log = await open(logPath, "a", 0o600);
    await chmod(logPath, 0o600);
    let child;
    try {
        if (!config.services) {
            await new Promise<void>((done, reject) => {
                const setup = spawn(
                    "flock",
                    [
                        "-x",
                        join(cache, "services.lock"),
                        process.execPath,
                        script,
                        "services",
                    ],
                    { stdio: ["ignore", log.fd, log.fd] },
                );
                setup.once("error", reject);
                setup.once("exit", (code) =>
                    code === 0
                        ? done()
                        : reject(
                              new Error(
                                  `Local services failed; private log: ${logPath}`,
                              ),
                          ),
                );
            });
        }
        child = spawn(
            "flock",
            [
                "-n",
                "-E",
                "75",
                join(registry, `${id}.lock`),
                ...(config.services
                    ? []
                    : ["heim", "env", "run", `${config.project}/dev`, "--"]),
                process.execPath,
                script,
                "supervise",
                configPath,
            ],
            {
                detached: true,
                stdio: ["ignore", log.fd, log.fd],
            },
        );
        child.on("error", () => {});
        child.unref();
    } finally {
        await log.close();
    }
    const started = Date.now();
    while (Date.now() - started < 180_000) {
        try {
            const status = await control(socket, "status");
            if (status.includes('"status":"ready"')) {
                await printUrls(root);
                console.log(
                    `Ready in ${((Date.now() - started) / 1000).toFixed(1)}s`,
                );
                return;
            }
        } catch {
            /* Heim and the supervisor are starting. */
        }
        if (child.exitCode === 75) {
            await setTimeout(200);
            return main();
        }
        if (child.exitCode !== null || child.signalCode !== null)
            throw new Error(`Dev startup failed; private log: ${logPath}`);
        await setTimeout(200);
    }
    await control(socket, "stop").catch(() => {});
    throw new Error(`Dev startup timed out; private log: ${logPath}`);
}
async function printUrls(root: string) {
    const lane = await readLane(join(root, ".dev-stack"));
    for (const [name, url] of Object.entries(lane.urls))
        console.log(`${name}: ${url}`);
}
main().catch((error: unknown) => {
    if (["supervise", "services"].includes(process.argv[2] ?? ""))
        console.error(error);
    // Product hooks and subprocesses can carry secrets in errors; only expose our own CLI guidance.
    if (
        error instanceof Error &&
        /^(Usage:|Test command failed to run|Add \.dev-stack|Invalid dev\.config|Run dev:up|Dev startup|Local services|Dev lane teardown)/.test(
            error.message,
        )
    )
        console.error(error.message);
    else
        console.error(
            "dsp-dev failed. Check .dev-stack/supervisor.log (private; may contain credentials).",
        );
    process.exitCode = 1;
});
