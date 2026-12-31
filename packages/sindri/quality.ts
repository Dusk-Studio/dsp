import { createHash } from "node:crypto";

import { Clock, Effect, type FileSystem } from "effect";

import { commandFailure } from "./command-diagnostics.ts";
import { runCommand } from "./command.ts";
import { ConfigError } from "./config-error.ts";
import type { Diagnostic, KeyedDiagnostic } from "./config.ts";
import type { SindriContext } from "./contracts.ts";
import { applyExceptions } from "./exceptions.ts";
import { selectFiles, workingFiles } from "./file-selection.ts";
import { SourceConfigError } from "./layers.ts";
import { checkLocalPaths } from "./local-path-check.ts";
import { deadCode, formatFiles, lintFiles } from "./native-tools.ts";
import { checkSource } from "./owner-cycles.ts";

const locationOrder = (a: Diagnostic, b: Diagnostic) =>
    a.file.localeCompare(b.file) ||
    a.line - b.line ||
    a.rule.localeCompare(b.rule);

const sindriCheck = { name: "sindri", checkKey: "builtin:sindri" };

const utcNow = Effect.map(Clock.currentTimeMillis, (ms) =>
    new Date(ms).toISOString(),
);

const timeCheck = Effect.fnUntraced(function* <A, E, R>(
    identity: { name: string; checkKey: string },
    task: Effect.Effect<A, E, R>,
) {
    const startedAt = yield* utcNow;
    const result = yield* Effect.result(task);
    const finishedAt = yield* utcNow;
    return { checkRun: { ...identity, startedAt, finishedAt }, result };
});

export const runQuality = Effect.fnUntraced(function* (
    { root, file: configFile, config }: SindriContext,
    options: { changed: boolean; staged: boolean; base?: string },
) {
    const working = yield* workingFiles(root);
    const selected = yield* selectFiles(root, working, options);
    const selectedSet = new Set(selected);
    const partial = options.changed || options.staged;
    const source = config.source;
    const graphEnabled =
        source &&
        (source.exports ||
            source.layers?.length ||
            source.owners?.length ||
            source.roots?.length ||
            source.restricted?.length);

    const analyzers: {
        name: string;
        task: Effect.Effect<
            Diagnostic[],
            { message: string },
            FileSystem.FileSystem
        >;
    }[] = [
        { name: "oxfmt", task: formatFiles(root, working.files) },
        {
            name: "oxlint",
            task: lintFiles(root, working.files, config.quality.oxlint).pipe(
                Effect.map(({ diagnostics }) => diagnostics),
            ),
        },
        { name: "knip", task: deadCode(root) },
        {
            name: "sindri",
            task: Effect.gen(function* () {
                const paths = yield* checkLocalPaths(
                    root,
                    options,
                    working,
                    config.quality.localPathExceptions,
                );
                if (!graphEnabled) return paths;
                const graph = yield* checkSource(
                    root,
                    source,
                    working,
                    options.base,
                );
                return [...paths, ...graph];
            }),
        },
    ];
    const occurrences = new Map<string, number>();
    const commands = (config.quality.commands ?? []).map(
        ({ name, format, command }) => {
            const digest = createHash("sha256")
                .update(JSON.stringify([name, command, format ?? null]))
                .digest("hex");
            const occurrence = (occurrences.get(digest) ?? 0) + 1;
            occurrences.set(digest, occurrence);
            const [executable, ...args] = command;
            return {
                name,
                checkKey: `command:${digest}:${occurrence}`,
                format,
                task: runCommand(executable, args, { cwd: root }),
            };
        },
    );
    const settled = yield* Effect.all(
        [
            ...analyzers.map(({ name, task }) =>
                timeCheck({ name, checkKey: `builtin:${name}` }, task).pipe(
                    Effect.map((run) => ({
                        ...run,
                        kind: "analyzer" as const,
                    })),
                ),
            ),
            ...commands.map(({ name, checkKey, format, task }) =>
                timeCheck({ name, checkKey }, task).pipe(
                    Effect.map((run) => ({
                        ...run,
                        kind: "command" as const,
                        format,
                    })),
                ),
            ),
        ],
        { concurrency: 4 },
    );
    const diagnostics: KeyedDiagnostic[] = [];
    const commandDiagnostics: KeyedDiagnostic[] = [];
    const commandViolations: {
        checkKey: string;
        name: string;
        code: number;
        output: string;
    }[] = [];
    const toolFailures: { checkKey: string; tool: string; message: string }[] =
        [];
    for (const item of settled) {
        const {
            kind,
            checkRun: { name, checkKey },
            result,
        } = item;
        if (result._tag === "Failure") {
            const error = result.failure;
            if (error instanceof SourceConfigError)
                return yield* new ConfigError(
                    error.message,
                    configFile,
                    error.path,
                    error,
                );
            toolFailures.push({ checkKey, tool: name, message: error.message });
        } else if (kind === "analyzer") {
            for (const diagnostic of result.success)
                diagnostics.push({ ...diagnostic, checkKey });
        } else if (result.success.code !== 0) {
            const failure = commandFailure(
                root,
                name,
                item.format,
                result.success,
            );
            for (const diagnostic of failure.diagnostics)
                commandDiagnostics.push({ ...diagnostic, checkKey });
            commandViolations.push({ ...failure.violation, checkKey });
        }
    }
    const exceptions = config.quality.exceptions ?? [];
    const checkRuns = settled.map(({ checkRun }) => checkRun);
    const sorted = diagnostics.sort(locationOrder);
    const exceptionStart = exceptions.length > 0 ? yield* utcNow : undefined;
    // Apply exceptions before narrowing analyzer findings to the selected files.
    const findings = applyExceptions(
        sorted,
        exceptions,
        (rule) =>
            !toolFailures.some(
                ({ checkKey }) => checkKey === `builtin:${rule.split("/")[0]}`,
            ),
        sindriCheck.checkKey,
    );
    if (exceptionStart !== undefined) {
        const finishedAt = yield* utcNow;
        const graphRun = checkRuns.find(
            ({ checkKey }) => checkKey === sindriCheck.checkKey,
        );
        if (graphRun) graphRun.finishedAt = finishedAt;
        else
            checkRuns.push({
                ...sindriCheck,
                startedAt: exceptionStart,
                finishedAt,
            });
    }
    return {
        diagnostics: [
            ...findings.filter(
                (item) =>
                    !partial ||
                    selectedSet.has(item.file) ||
                    (item.tool === "sindri" && item.rule === "local-path") ||
                    (item.tool === "sindri" && item.rule === "owner-cycle"),
            ),
            ...commandDiagnostics,
        ].sort(locationOrder),
        commandViolations,
        toolFailures,
        exceptionCount: exceptions.length,
        checks: settled.map(({ checkRun }) => checkRun.name),
        checkRuns,
    };
});

export const runLint = Effect.fnUntraced(function* (
    { root, config: { quality } }: SindriContext,
    paths: string[],
) {
    const working = yield* workingFiles(root, paths);
    const { checkRun, result } = yield* timeCheck(
        { name: "oxlint", checkKey: "builtin:oxlint" },
        lintFiles(root, working.files, quality.oxlint, true),
    );
    const report = {
        checks: [checkRun.name],
        checkRuns: [checkRun],
        commandViolations: [],
    };
    if (result._tag === "Failure")
        return {
            ...report,
            diagnostics: [],
            toolFailures: [
                {
                    checkKey: checkRun.checkKey,
                    tool: checkRun.name,
                    message: result.failure.message,
                },
            ],
            exceptionCount: 0,
        };

    const { diagnostics, analyzed } = result.success;
    const startedAt = yield* utcNow;
    const exceptions = (quality.exceptions ?? []).filter(
        ({ rule, files }) =>
            rule.startsWith("oxlint/") &&
            Object.keys(files).some((file) => analyzed.has(file)),
    );
    const findings = applyExceptions(
        diagnostics
            .sort(locationOrder)
            .map((item) => ({ ...item, checkKey: checkRun.checkKey })),
        exceptions,
        (_, file) => analyzed.has(file),
        sindriCheck.checkKey,
    );
    if (exceptions.length)
        report.checkRuns.push({
            ...sindriCheck,
            startedAt,
            finishedAt: yield* utcNow,
        });
    return {
        ...report,
        diagnostics: findings.sort(locationOrder),
        toolFailures: [],
        exceptionCount: exceptions.length,
    };
});
