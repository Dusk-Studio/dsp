import { fork } from "node:child_process";
import { once } from "node:events";
import {
    mkdir,
    mkdtemp,
    readdir,
    readFile,
    rm,
    symlink,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { Effect, Schema } from "effect";
import { expect, it } from "vitest";

import { invokeRemote, remote } from "./remotes.ts";

it("round-trips an encoded query and validates the real SvelteKit reply", async () => {
    const fixture = fileURLToPath(new URL("./test/remote-app", import.meta.url));
    const app = await mkdtemp(join(tmpdir(), "dusk-remote-"));
    try {
        for (const file of await readdir(fixture, { recursive: true })) {
            if (!file.endsWith(".fixture")) continue;
            const destination = join(app, file.slice(0, -".fixture".length));
            await mkdir(dirname(destination), { recursive: true });
            await writeFile(destination, await readFile(join(fixture, file)));
        }
        await writeFile(join(app, "package.json"), '{"type":"module"}\n');
        await symlink(
            fileURLToPath(new URL("./node_modules", import.meta.url)),
            join(app, "node_modules"),
            "dir",
        );

        const server = fork(join(app, "serve.mjs"), { cwd: app, execArgv: [] });
        const exited = once(server, "exit");
        try {
            const baseURL: unknown = await Promise.race([
                once(server, "message", {
                    signal: AbortSignal.timeout(10_000),
                }).then(([url]) => url),
                exited.then(([code]) => {
                    throw new Error(
                        `SvelteKit fixture exited before listening (${code})`,
                    );
                }),
            ]);
            if (typeof baseURL !== "string")
                throw new Error("Missing SvelteKit fixture URL");

            // SvelteKit loads its remote module when it first renders the page.
            const page = await fetch(baseURL, {
                signal: AbortSignal.timeout(5_000),
            });
            expect(page.status).toBe(200);
            await page.text();

            const input = Schema.Struct({ text: Schema.NumberFromString });
            const read = remote("query", "src/lib/calls.remote.js", "read", {
                input,
                output: Schema.Struct({
                    input,
                    date: Schema.Date,
                    amount: Schema.BigInt,
                }),
            });
            await expect(
                Effect.runPromise(invokeRemote(read, { text: 42 }, { baseURL })),
            ).resolves.toEqual({
                status: 200,
                type: "result",
                result: {
                    input: { text: 42 },
                    date: new Date("2026-01-01"),
                    amount: 42n,
                },
            });
            await expect(
                Effect.runPromise(
                    invokeRemote(
                        { ...read, output: Schema.String },
                        { text: 42 },
                        { baseURL },
                    ),
                ),
            ).rejects.toMatchObject({
                _tag: "RemotePayloadError",
                direction: "output",
            });
        } finally {
            server.kill();
            await exited;
        }
    } finally {
        await rm(app, { recursive: true, force: true });
    }
}, 20_000);
