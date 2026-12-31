import { Effect, FileSystem, Path, Stream } from "effect";
import { ChildProcess } from "effect/process";

export const toolFixture = Effect.fn("toolFixture")(function* (prefix: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix });
    const run = Effect.fn("toolFixture.run")(function* (
        command: string,
        args: string[],
    ) {
        const child = yield* ChildProcess.make(command, args, {
            cwd,
            stdin: "ignore",
        });
        return yield* Effect.all(
            {
                status: child.exitCode,
                stdout: child.stdout.pipe(Stream.decodeText(), Stream.mkString),
                stderr: child.stderr.pipe(Stream.decodeText(), Stream.mkString),
            },
            { concurrency: "unbounded" },
        );
    });
    return { fs, path, cwd, run };
});
