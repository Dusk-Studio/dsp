/// <reference types="bun" />

import { open } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";

import { Effect, FileSystem } from "effect";

export interface CommandResult {
    code: number;
    stdout: string;
    stderr: string;
}

const outputLimit = 32 * 1024 * 1024;
// Guards against a hung tool; a whole-workspace type-aware lint of a large product can take several minutes on a CI runner.
const timeoutMs = 20 * 60_000;

export const runCommand = Effect.fnUntraced(function* (
    executable: string,
    args: readonly string[],
    {
        cwd,
        env = process.env,
        stripAnsi = true,
    }: { cwd: string; env?: NodeJS.ProcessEnv; stripAnsi?: boolean },
) {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({
        prefix: "sindri-command-",
    });
    const output = (name: "stdout" | "stderr") => {
        const path = join(directory, name);
        return Effect.acquireRelease(
            Effect.tryPromise({
                try: () => open(path, "w"),
                catch: (cause) =>
                    new Error(`Cannot capture ${executable} ${name}`, { cause }),
            }),
            (handle) => Effect.promise(() => handle.close()),
        ).pipe(Effect.map((handle) => ({ path, fd: handle.fd, name })));
    };
    // A command may exit before flushing buffered output to a pipe.
    const stdout = yield* output("stdout");
    const stderr = yield* output("stderr");
    const detached = process.platform !== "win32";
    const child = yield* Effect.acquireRelease(
        Effect.try({
            try: () =>
                Bun.spawn([executable, ...args], {
                    cwd,
                    env,
                    stdin: "ignore",
                    stdout: stdout.fd,
                    stderr: stderr.fd,
                    detached,
                }),
            catch: (cause) => new Error(`Cannot start ${executable}`, { cause }),
        }),
        (processHandle) =>
            Effect.sync(() => {
                if (
                    processHandle.exitCode !== null ||
                    processHandle.signalCode !== null
                )
                    return;
                try {
                    if (detached) process.kill(-processHandle.pid, "SIGKILL");
                    else processHandle.kill("SIGKILL");
                } catch {
                    // The process exited before cleanup could signal it.
                }
            }),
    );
    const code = yield* Effect.tryPromise({
        try: () => child.exited,
        catch: (cause) => new Error(`Cannot wait for ${executable}`, { cause }),
    }).pipe(
        Effect.timeoutOrElse({
            duration: timeoutMs,
            orElse: () =>
                Effect.fail(
                    new Error(`${executable} timed out after ${timeoutMs} ms`),
                ),
        }),
    );
    const read = ({ name, path }: { name: string; path: string }) =>
        Effect.gen(function* () {
            if ((yield* fs.stat(path)).size > BigInt(outputLimit))
                return yield* Effect.fail(
                    new Error(
                        `${executable} ${name} exceeded ${outputLimit} bytes`,
                    ),
                );
            const text = yield* fs.readFileString(path);
            return stripAnsi ? stripVTControlCharacters(text) : text;
        });
    const [out, err] = yield* Effect.all([read(stdout), read(stderr)], {
        concurrency: 2,
    });
    if (child.signalCode !== null)
        return yield* Effect.fail(
            new Error(
                [
                    `${executable} terminated by ${child.signalCode}`,
                    out.trim(),
                    err.trim(),
                ]
                    .filter(Boolean)
                    .join("\n"),
            ),
        );
    return { code, stdout: out, stderr: err } satisfies CommandResult;
}, Effect.scoped);
