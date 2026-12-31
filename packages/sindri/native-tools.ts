import { isAbsolute, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { Effect, Schema } from "effect";

import { runCommand, type CommandResult } from "./command.ts";
import type { Diagnostic, QualityConfig } from "./config.ts";

const scripts = {
    oxfmt: () => new URL("../bin/oxfmt", import.meta.resolve("oxfmt")),
    oxlint: () => new URL("../bin/oxlint", import.meta.resolve("oxlint")),
    knip: () => new URL("./knip-cli.ts", import.meta.url),
};

const runTool = Effect.fnUntraced(function* (
    tool: keyof typeof scripts,
    root: string,
    args: string[],
    env = process.env,
) {
    const script = yield* Effect.try({
        try: () => fileURLToPath(scripts[tool]()),
        catch: (cause) => new Error(`Cannot locate ${tool}`, { cause }),
    });
    return yield* runCommand(process.execPath, [script, ...args], {
        cwd: root,
        env,
    });
});

function reportFailure(result: CommandResult, problem = "") {
    return new Error(
        [
            `Exit status ${result.code}${problem ? ` (${problem})` : ""}`,
            result.stderr.trim(),
            result.stdout.trim(),
        ]
            .filter(Boolean)
            .join("\n"),
    );
}

function checkExit(result: CommandResult, findings: number) {
    return result.code === 0 || (result.code === 1 && findings > 0)
        ? Effect.void
        : Effect.fail(reportFailure(result));
}

function relativeFilename(root: string, file: string): string {
    return isAbsolute(file) ? relative(root, file) : file.replace(/^\.\//, "");
}

export const formatFiles = Effect.fnUntraced(function* (
    root: string,
    files: string[],
) {
    const patterns = files.map(
        (file) => `./${file.replace(/[\\*?[\]{}()!]/g, "\\$&")}`,
    );
    const result = yield* runTool("oxfmt", root, [
        "--check",
        "--no-error-on-unmatched-pattern",
        "--",
        ...(patterns.length ? patterns : ["!**/*"]),
    ]);
    if (result.code === 0) return [];
    const selected = new Set(files);
    const listing =
        result.stdout.match(
            /^Checking formatting\.\.\.\r?\n\r?\n([\s\S]*?)\r?\n\r?\nFormat issues found/m,
        )?.[1] ?? "";
    const diagnostics = [
        ...listing.matchAll(/([\s\S]+?) \(\d+(?:\.\d+)?ms\)(?:\r?\n|$)/g),
    ]
        .map((match) => relativeFilename(root, match[1]!))
        .filter((file) => selected.has(file))
        .map(
            (file): Diagnostic => ({
                tool: "oxfmt",
                rule: "format",
                file,
                line: 1,
                message: "File is not formatted",
            }),
        );
    yield* checkExit(result, diagnostics.length);
    return diagnostics;
});

const optional = Schema.optionalKey;
const lintReport = Schema.Struct({
    number_of_files: optional(Schema.Finite),
    diagnostics: Schema.Array(
        Schema.Struct({
            code: optional(Schema.String),
            severity: optional(Schema.Literals(["warning", "error"])),
            filename: Schema.String,
            message: Schema.String,
            labels: optional(
                Schema.Array(
                    Schema.Struct({
                        span: optional(
                            Schema.Struct({
                                line: optional(Schema.NullOr(Schema.Finite)),
                            }),
                        ),
                    }),
                ),
            ),
        }),
    ),
});

function decodeReport<S extends Schema.Constraint>(
    schema: S,
    result: CommandResult,
) {
    return Schema.decodeEffect(Schema.fromJsonString(schema))(result.stdout).pipe(
        Effect.mapError(() => reportFailure(result, "invalid JSON report")),
    );
}

export const lintFiles = Effect.fnUntraced(function* (
    root: string,
    files: string[],
    options: QualityConfig["oxlint"],
    scoped = false,
) {
    const paths = files.filter((file) =>
        /\.(?:[cm]?[jt]sx?|svelte|vue|astro)$/.test(file),
    );
    const args = [
        ...(options?.typeAware ? ["--type-aware"] : []),
        ...(options?.reportUnusedDisableDirectives
            ? [
                  `--report-unused-disable-directives-severity=${options.reportUnusedDisableDirectives}`,
              ]
            : []),
        "--no-error-on-unmatched-pattern",
        ...(paths.length
            ? ["--", ...paths.map((file) => `./${file}`)]
            : ["--ignore-pattern", "**", "."]),
    ];
    const result = yield* runTool("oxlint", root, ["--format", "json", ...args]);
    const report = yield* decodeReport(lintReport, result);
    yield* checkExit(result, report.diagnostics.length);
    // A clean file and an ignored file both produce zero diagnostics. Only one paid down debt.
    const analyzed = new Set(paths);
    if (scoped && report.number_of_files !== paths.length) {
        const listing = yield* runTool("oxlint", root, [
            "--debug=files",
            ...args,
        ]);
        yield* checkExit(listing, 0);
        const listed = new Set(
            listing.stdout
                .split(/\r?\n/)
                .map((file) => relativeFilename(root, file)),
        );
        for (const file of analyzed) if (!listed.has(file)) analyzed.delete(file);
        if (analyzed.size !== report.number_of_files)
            return yield* Effect.fail(
                new Error("Oxlint file list disagrees with the lint report"),
            );
    }
    const diagnostics = report.diagnostics.map(
        (item): Diagnostic => ({
            tool: "oxlint",
            severity: item.severity ?? "error",
            rule: (item.code ?? "parse").replace(/^([^()]+)\((.+)\)$/, "$1/$2"),
            file: relativeFilename(root, item.filename),
            line: item.labels?.[0]?.span?.line ?? 1,
            message: item.message,
        }),
    );
    return { diagnostics, analyzed };
});

const knipReport = Schema.Struct({
    issues: Schema.Array(
        Schema.StructWithRest(Schema.Struct({ file: Schema.String }), [
            Schema.Record(Schema.String, Schema.Unknown),
        ]),
    ),
});
const knipMember = Schema.Struct({
    name: optional(Schema.String),
    line: optional(Schema.Finite),
});
const knipMembers = Schema.Array(knipMember);
const knipGroups = Schema.Array(Schema.NonEmptyArray(knipMember));

export const deadCode = Effect.fnUntraced(function* (root: string) {
    const result = yield* runTool("knip", root, [
        "--reporter",
        "json",
        "--no-progress",
    ]);
    const report = yield* decodeReport(knipReport, result);
    const diagnostics: Diagnostic[] = [];
    for (const { file, owners: _owners, ...rules } of report.issues) {
        for (const [rule, entries] of Object.entries(rules)) {
            const members = yield* (
                rule === "duplicates" || rule === "cycles"
                    ? Schema.decodeUnknownEffect(knipGroups)(entries).pipe(
                          Effect.map((groups) =>
                              groups.map(([first, ...others]) => ({
                                  ...first,
                                  name: [first, ...others]
                                      .map((member) => member.name)
                                      .join(", "),
                              })),
                          ),
                      )
                    : Schema.decodeUnknownEffect(knipMembers)(entries)
            ).pipe(
                Effect.mapError(() =>
                    reportFailure(result, `invalid ${rule} issues`),
                ),
            );
            for (const member of members)
                diagnostics.push({
                    tool: "knip",
                    rule,
                    file: relativeFilename(root, file),
                    line: member.line ?? 1,
                    message: member.name ? `${rule}: ${member.name}` : rule,
                });
        }
    }
    yield* checkExit(result, diagnostics.length);
    return diagnostics;
});
