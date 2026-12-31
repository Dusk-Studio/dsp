#!/usr/bin/env bun
import { dirname } from "node:path";
import { parseArgs } from "node:util";

import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Cause, Effect, Exit, FileSystem } from "effect";

import { workingFiles } from "./file-selection.ts";
import { enterHeavySlot } from "./heavy.ts";
import { ConfigError, loadSindriConfig } from "./index.ts";
import { hasLocalPath, localPathMessage } from "./local-path.ts";
import { cycleSnapshot, sourceGraph } from "./owner-cycles.ts";
import { runLint, runQuality } from "./quality.ts";

const help = `Usage: sindri quality [--changed [--base <ref>] | --staged] [--json] [--json-file <path>]

       sindri lint <path>... [--json] [--json-file <path>]
       sindri owner-cycles
       sindri commit-msg <file>

Run only Oxlint and its counted exceptions with lint. Paths are relative to the Git root.
Print cyclic imports with owner-cycles.
Check the Git workspace with Oxfmt, Oxlint, Knip and configured checks.
--changed  Select changed and untracked paths. The base defaults to HEAD.
--staged   Select paths staged in Git.
--json-file <path>  Write the JSON result to a file.`;

class UsageError extends Error {}

function options(args: string[]) {
    const [command, ...flags] = args;
    const globalHelp = command === "--help" || command === "-h";
    if (!globalHelp && command !== "quality" && command !== "lint")
        throw new UsageError(
            "Expected sindri quality or lint. Run sindri --help.",
        );
    const { values, positionals } = parseArgs({
        allowPositionals: command === "lint",
        args: globalHelp ? ["--help"] : flags,
        options: {
            json: { type: "boolean" },
            "json-file": { type: "string" },
            help: { type: "boolean", short: "h" },
            changed: { type: "boolean", default: false },
            staged: { type: "boolean", default: false },
            base: { type: "string" },
        },
    });
    if (values["json-file"]?.trim() === "")
        throw new UsageError("--json-file requires a path");
    return { ...values, lintPaths: command === "lint" ? positionals : undefined };
}

function errorResult(error: { message: string }) {
    return {
        error:
            error instanceof ConfigError
                ? {
                      code: error.code,
                      message: error.message,
                      file: error.file,
                      path: error.path,
                  }
                : {
                      code:
                          error instanceof UsageError
                              ? "USAGE_ERROR"
                              : "EXECUTION_ERROR",
                      message: error.message,
                  },
    };
}

function printReport(report: Effect.Success<ReturnType<typeof runQuality>>) {
    for (const item of report.diagnostics) {
        const position =
            item.column === undefined
                ? `${item.line}`
                : `${item.line}:${item.column}`;
        console.log(
            `${item.file}:${position} [${item.tool}/${item.rule}] ${item.severity === "warning" ? "warning: " : ""}${item.message}`,
        );
        if (item.importChain) console.log(`  ${item.importChain.join(" -> ")}`);
    }
    for (const { name, code, output } of report.commandViolations) {
        console.log(`[${name}/exit] Exited with code ${code}`);
        if (output) console.log(output);
    }
    for (const { tool, message } of report.toolFailures)
        console.error(`Tool failure [${tool}] ${message}`);
    console.log(
        `${report.diagnostics.filter((item) => item.severity !== "warning").length + report.commandViolations.length} violations, ${report.diagnostics.filter((item) => item.severity === "warning").length} warnings, ${report.toolFailures.length} tool failures`,
    );
    console.log(`Ran: ${report.checks.join(", ")}`);
}

const main = Effect.fnUntraced(function* (args: string[]) {
    return yield* Effect.gen(function* () {
        if (args[0] === "commit-msg" && args.length === 2 && args[1]) {
            const fs = yield* FileSystem.FileSystem;
            const message = yield* fs.readFileString(args[1]);
            if (!hasLocalPath(message)) return 0;
            console.error(`Commit message: ${localPathMessage}`);
            return 1;
        }
        if (args.length === 1 && args[0] === "owner-cycles") {
            const { root, config } = yield* loadSindriConfig();
            const source = config.source;
            if (!source?.roots?.length && !source?.owners?.length)
                return yield* Effect.fail(
                    new UsageError("Set source.roots or source.owners first"),
                );
            const working = yield* workingFiles(root);
            const findings = yield* sourceGraph(root, source, working.files);
            for (const entry of cycleSnapshot(findings)) console.log(entry);
            return 0;
        }
        const flags = yield* Effect.try({
            try: () => options(args),
            catch: (cause) =>
                new UsageError(
                    cause instanceof Error ? cause.message : String(cause),
                ),
        });
        const { changed, staged, base, json, "json-file": jsonFile } = flags;
        const result = yield* Effect.gen(function* () {
            if (changed && staged)
                return yield* Effect.fail(
                    new UsageError("--changed and --staged cannot be combined"),
                );
            if (base !== undefined && !changed)
                return yield* Effect.fail(
                    new UsageError("--base requires --changed"),
                );
            if (base?.trim() === "")
                return yield* Effect.fail(
                    new UsageError("--base requires a ref"),
                );
            if (flags.help) return;
            if (flags.lintPaths) {
                if (changed || staged)
                    return yield* Effect.fail(
                        new UsageError(
                            "sindri lint takes paths, not --changed or --staged",
                        ),
                    );
                if (
                    !flags.lintPaths.length ||
                    flags.lintPaths.some(
                        (path) =>
                            !path.trim() ||
                            path.startsWith("/") ||
                            path.split("/").includes(".."),
                    )
                )
                    return yield* Effect.fail(
                        new UsageError(
                            "sindri lint requires workspace-relative paths",
                        ),
                    );
                return yield* runLint(yield* loadSindriConfig(), flags.lintPaths);
            }
            const context = yield* loadSindriConfig();
            return yield* runQuality(context, {
                changed,
                staged,
                ...(base === undefined ? {} : { base }),
            });
        }).pipe(Effect.catch((error) => Effect.succeed(errorResult(error))));
        if (result === undefined) {
            console.log(help);
            return 0;
        }
        if (!json) {
            if ("error" in result) console.error(result.error.message);
            else printReport(result);
        }
        if (jsonFile !== undefined) {
            const fs = yield* FileSystem.FileSystem;
            yield* fs.makeDirectory(dirname(jsonFile), { recursive: true });
            yield* fs.writeFileString(jsonFile, JSON.stringify(result) + "\n");
        }
        if (json) console.log(JSON.stringify(result));

        if ("error" in result || result.toolFailures.length > 0) return 2;
        return result.diagnostics.some((item) => item.severity !== "warning") ||
            result.commandViolations.length > 0
            ? 1
            : 0;
    }).pipe(
        Effect.catch((error) =>
            Effect.sync(() => {
                if (args.includes("--json"))
                    console.log(JSON.stringify(errorResult(error)));
                else console.error(error.message);
                return 2;
            }),
        ),
    );
});

const args = process.argv.slice(2);
const terminator = args.indexOf("--");
const flags = terminator < 0 ? args : args.slice(0, terminator);
if (
    ["quality", "lint", "owner-cycles"].includes(args[0] ?? "") &&
    !flags.includes("--help") &&
    !flags.includes("-h")
) {
    try {
        enterHeavySlot([process.execPath, ...process.argv.slice(1)]);
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(2);
    }
}

BunRuntime.runMain(main(args).pipe(Effect.provide(BunServices.layer)), {
    disableErrorReporting: true,
    teardown(exit, onExit) {
        if (Exit.isSuccess(exit))
            onExit(typeof exit.value === "number" ? exit.value : 2);
        else if (Cause.hasInterruptsOnly(exit.cause)) onExit(130);
        else {
            console.error(Cause.pretty(exit.cause));
            onExit(2);
        }
    },
});
