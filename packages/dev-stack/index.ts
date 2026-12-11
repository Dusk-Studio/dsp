import { spawn } from "node:child_process";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface DevLane {
    id: string;
    directory: string;
    ports: Record<string, number>;
    urls: Record<string, string>;
    databaseUrl: string;
    redisUrl: string;
    credential: { email: string; password: string; data: Record<string, string> };
}

export interface DevStackConfig {
    project: string;
    /** Files or directories that determine the migrated, seeded template. */
    templateSources: string[];
    ports: string[];
    env: (lane: DevLane) => Record<string, string>;
    processes: (lane: DevLane) => { command: string[]; ready: string }[];
    prepare: (databaseUrl: string) => Promise<void>;
    seed: (lane: DevLane) => Promise<void>;
    /** Use the real sign-in flow and save browser storage state under directory. */
    login: (lane: DevLane) => Promise<void>;
    /** Test seam: use the existing self-test Postgres and dedicated Redis. */
    services?: { databaseUrl: string; redisUrl: string; databasePrefix: string };
}

export async function writePrivateJson(path: string, value: unknown) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await chmod(dirname(path), 0o700);
    await writeFile(path, JSON.stringify(value), { mode: 0o600 });
    await chmod(path, 0o600);
}

/** Child output stays in the supervisor's private log. Never put secrets in argv. */
export function run(command: string[], env: Record<string, string> = {}) {
    const [executable, ...args] = command;
    if (!executable) throw new Error("Empty dev command");
    return new Promise<void>((resolve, reject) => {
        const child = spawn(executable, args, {
            env: { ...process.env, ...env },
            stdio: "inherit",
        });
        child.once("error", () =>
            reject(new Error(`Could not start ${executable}`)),
        );
        child.once("exit", (code) =>
            code === 0
                ? resolve()
                : reject(new Error(`${executable} exited (${code})`)),
        );
    });
}
