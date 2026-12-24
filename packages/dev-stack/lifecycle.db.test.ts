import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { redisCommands } from "@dusk/test-db";
import { Effect } from "effect";
import { Client } from "pg";
import { expect, it } from "vitest";

import { readLane } from "./state.ts";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
function command(root: string, action: string) {
    return new Promise<string>((resolve, reject) => {
        const child = spawn(process.execPath, [cli, action], {
            cwd: root,
            env: process.env,
        });
        let output = "";
        child.stdout.on("data", (value: Buffer) => {
            output += value.toString();
        });
        child.stderr.on("data", (value: Buffer) => {
            output += value.toString();
        });
        child.on("error", reject);
        child.on("exit", (code) =>
            code === 0
                ? resolve(output)
                : reject(
                      new Error(
                          `CLI ${action} failed (${code}); private fixture ${root}`,
                      ),
                  ),
        );
    });
}

it("runs two lanes through the CLI, isolates ports, seeded databases and Redis, and cleans both on down", async () => {
    const databaseUrl = process.env.TEST_DATABASE_URL;
    const redisUrl = process.env.REDIS_URL;
    if (!databaseUrl || !redisUrl)
        throw new Error("Run with heim env run dusk-shared/dev");
    const target = new URL(databaseUrl);
    if (
        (target.host !== "localhost:5432" && target.host !== "127.0.0.1:5432") ||
        target.pathname !== "/dusk_shared_test"
    )
        throw new Error(
            "Self-test requires dusk_shared_test on localhost:5432 or 127.0.0.1:5432",
        );
    const base = await mkdtemp(join(tmpdir(), "dsp-dev-test-"));
    const roots = [join(base, "one"), join(base, "two")];
    const pgModule = fileURLToPath(import.meta.resolve("pg"));
    const services = {
        databaseUrl,
        redisUrl,
        databasePrefix: "dusk_shared_test_dev",
    };
    for (const root of roots) {
        await mkdir(root, { mode: 0o700 });
        spawnSync("git", ["init", "-q"], { cwd: root });
        await writeFile(join(root, ".gitignore"), ".dev-stack/\n");
        await writeFile(join(root, "package.json"), '{"type":"module"}');
        await writeFile(
            join(root, "server.mjs"),
            `import { createServer } from 'node:http';\ncreateServer((_, response) => response.end('ready')).listen(Number(process.env.PORT), '127.0.0.1');\n`,
        );
        await writeFile(
            join(root, "dev.config.ts"),
            `
import { Client } from ${JSON.stringify(pgModule)};
import { access } from 'node:fs/promises';
export default {
    project: 'dusk-shared', ports: ['viewer'], templateSources: ['server.mjs'],
    services: ${JSON.stringify(services)},
    env: (lane) => ({ PORT: String(lane.ports.viewer) }),
    processes: (lane) => [{ command: [process.execPath, 'server.mjs'], ready: lane.urls.viewer }],
    prepare: async (url) => { const client = new Client({ connectionString: url }); await client.connect(); try { await client.query("CREATE TABLE fixture (value text); INSERT INTO fixture VALUES ('seed')"); } finally { await client.end(); } },
    seed: async () => { try { await access('fail-seed'); } catch { return; } throw new Error('fixture seed failure'); }, login: async () => {},
};
`,
            { mode: 0o600 },
        );
    }
    const adminUrl = new URL(databaseUrl);
    adminUrl.pathname = "/postgres";
    const admin = new Client({ connectionString: adminUrl.href });
    await admin.connect();
    const names: string[] = [];
    try {
        const output = await Promise.all(
            roots.map((root) => command(root, "up")),
        );
        const lanes = await Promise.all(
            roots.map((root) => readLane(join(root, ".dev-stack"))),
        );
        expect(new Set(lanes.map((lane) => lane.ports.viewer)).size).toBe(2);
        expect(new Set(lanes.map((lane) => lane.databaseUrl)).size).toBe(2);
        expect(new Set(lanes.map((lane) => lane.redisUrl)).size).toBe(2);
        for (const [index, lane] of lanes.entries()) {
            names.push(new URL(lane.databaseUrl).pathname.slice(1));
            expect(output[index]).not.toContain(lane.credential.password);
            expect(
                (await stat(join(lane.directory, "state.json"))).mode & 0o777,
            ).toBe(0o600);
            const client = new Client({ connectionString: lane.databaseUrl });
            await client.connect();
            try {
                expect(
                    (await client.query("SELECT value FROM fixture")).rows,
                ).toEqual([{ value: "seed" }]);
                await client.query("INSERT INTO fixture VALUES ($1)", [lane.id]);
            } finally {
                await client.end();
            }
            await Effect.runPromise(
                redisCommands(lane.redisUrl, [["SET", "lane", lane.id]]),
            );
            const url = lane.urls.viewer;
            if (!url) throw new Error("No viewer URL");
            expect(await (await fetch(url)).text()).toBe("ready");
        }
        for (const lane of lanes)
            expect(
                await Effect.runPromise(
                    redisCommands(lane.redisUrl, [["GET", "lane"]]),
                ),
            ).toEqual([lane.id]);
        expect(await command(roots[0] ?? base, "ls")).toContain(lanes[1]?.id);
        expect(await command(roots[0] ?? base, "up")).toContain(
            lanes[0]?.urls.viewer,
        );
        await Promise.all(roots.map((root) => command(root, "down")));
        expect(
            (
                await admin.query(
                    "SELECT datname FROM pg_database WHERE datname = ANY($1)",
                    [names],
                )
            ).rows,
        ).toEqual([]);
        for (const lane of lanes) {
            expect(
                await Effect.runPromise(
                    redisCommands(lane.redisUrl, [["GET", "lane"]]),
                ),
            ).toEqual([null]);
            await expect(
                readFile(join(lane.directory, "state.json")),
            ).rejects.toMatchObject({ code: "ENOENT" });
            await expect(fetch(lane.urls.viewer ?? "")).rejects.toThrow();
        }
        const first = roots[0];
        if (!first) throw new Error("Missing fixture");
        await writeFile(join(first, "fail-seed"), "");
        await expect(command(first, "up")).rejects.toThrow("CLI up failed");
        expect(
            (
                await admin.query(
                    "SELECT datname FROM pg_database WHERE datname = ANY($1)",
                    [names],
                )
            ).rows,
        ).toEqual([]);
        await expect(readLane(join(first, ".dev-stack"))).rejects.toMatchObject({
            code: "ENOENT",
        });
    } finally {
        await Promise.all(
            roots.map((root) => command(root, "down").catch(() => {})),
        );
        // Templates are caches; delete only this self-test's guarded template names.
        const { rows } = await admin.query<{ datname: string }>(
            "SELECT datname FROM pg_database WHERE datname LIKE 'dusk_shared_test_dev_dusk_shared_%'",
        );
        for (const row of rows) {
            if (
                !/^dusk_shared_test_dev_dusk_shared_[a-f0-9]{12}$/.test(
                    row.datname,
                )
            )
                continue;
            await admin.query(`DROP DATABASE "${row.datname}" WITH (FORCE)`);
        }
        await admin.end();
    }
});
