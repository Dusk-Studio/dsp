import { pathToFileURL } from "node:url";

import { Effect, FileSystem, Path, Schema } from "effect";

import { runCommand } from "./command.ts";
import { ConfigError, schemaConfigError } from "./config-error.ts";
import { sindriConfigSchema, type SindriConfig } from "./contracts.ts";

export { ConfigError } from "./config-error.ts";
export type {
    SindriConfig,
    SindriContext,
    ValidatedSindriConfig,
} from "./contracts.ts";

export function defineSindriConfig<const T extends SindriConfig>(config: T): T {
    return config;
}

export function validateSindriConfig(value: unknown, file: string) {
    return Schema.decodeUnknownEffect(sindriConfigSchema, {
        onExcessProperty: "error",
        errors: "all",
        reportInput: false,
    })(value).pipe(Effect.mapError((cause) => schemaConfigError(file, cause)));
}

const workspaceRoot = Effect.fnUntraced(function* (cwd: string) {
    const { stdout, code } = yield* runCommand(
        "git",
        ["rev-parse", "--show-toplevel"],
        {
            cwd,
            stripAnsi: false,
        },
    );
    if (code !== 0 || !stdout.trim())
        return yield* new ConfigError("expected a Git workspace", cwd, "config");
    return stdout.trim();
});

export const loadSindriConfig = Effect.fnUntraced(function* (
    start = process.cwd(),
) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = path.resolve(start);
    const root = yield* workspaceRoot(cwd).pipe(
        Effect.mapError(
            (cause) =>
                new ConfigError("expected a Git workspace", cwd, "config", cause),
        ),
    );
    const file = path.join(root, "sindri.config.ts");
    const info = yield* fs
        .stat(file)
        .pipe(
            Effect.mapError(
                (cause) =>
                    new ConfigError(
                        "cannot read workspace config",
                        file,
                        "config",
                        cause,
                    ),
            ),
        );
    if (info.type !== "File")
        return yield* new ConfigError("expected a config file", file, "config");
    const url = pathToFileURL(file).href;
    const module: unknown = yield* Effect.tryPromise({
        try: () => import(/* @vite-ignore */ url),
        catch: (cause) =>
            new ConfigError(
                cause instanceof Error
                    ? cause.message
                    : "cannot import workspace config",
                file,
                "config",
                cause,
            ),
    });
    const value: unknown =
        typeof module === "object" && module !== null && "default" in module
            ? module.default
            : undefined;
    return { root, file, config: yield* validateSindriConfig(value, file) };
});
