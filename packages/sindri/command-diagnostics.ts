import { isAbsolute, relative, resolve, sep } from "node:path";

import { Option, Schema } from "effect";

import type { CommandResult } from "./command.ts";
import type { Diagnostic, QualityConfig } from "./config.ts";

type Format = NonNullable<QualityConfig["commands"]>[number]["format"];

const decodeSvelteWorkspace = Schema.decodeUnknownOption(
    Schema.fromJsonString(Schema.String),
);
const decodeSvelteDiagnostic = Schema.decodeUnknownOption(
    Schema.fromJsonString(
        Schema.Struct({
            type: Schema.Literals(["ERROR", "WARNING"]),
            filename: Schema.String,
            start: Schema.Struct({
                line: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
                character: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
            }),
            message: Schema.String,
            code: Schema.optionalKey(
                Schema.Union([Schema.String, Schema.Number]),
            ),
        }),
    ),
);

function workspaceFile(root: string, cwd: string, file: string) {
    const path = relative(root, resolve(cwd, file));
    if (!path || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path))
        return;
    return path.split(sep).join("/");
}

function parseTsc(root: string, tool: string, text: string) {
    const diagnostics: Diagnostic[] = [];
    const raw: string[] = [];
    let current: Diagnostic | undefined;
    for (const row of text.split(/\r?\n/)) {
        if (current && /^[\t ]+\S/.test(row)) {
            current.message += `\n${row}`;
            continue;
        }
        current = undefined;
        const match =
            /^(.*)\(([1-9]\d*),([1-9]\d*)\): (?:error|warning) (TS\d+): (.*)$/.exec(
                row,
            );
        const [, path = "", line, column, rule, message] = match ?? [];
        const file = path && workspaceFile(root, root, path);
        if (file && rule && message !== undefined) {
            current = {
                tool,
                rule,
                file,
                line: Number(line),
                column: Number(column),
                message,
            };
            diagnostics.push(current);
        } else raw.push(row);
    }
    return { diagnostics, raw: raw.join("\n") };
}

function parseSvelte(root: string, tool: string, text: string) {
    const diagnostics: Diagnostic[] = [];
    const raw: string[] = [];
    let cwd: string | undefined;
    for (const row of text.split(/\r?\n/)) {
        const record = /^\d+ (.*)$/.exec(row)?.[1];
        if (record?.startsWith("START ")) {
            const workspace = decodeSvelteWorkspace(record.slice(6));
            if (Option.isSome(workspace)) {
                cwd = resolve(root, workspace.value);
                continue;
            }
            cwd = undefined;
        }
        if (cwd && record?.startsWith("{")) {
            const result = decodeSvelteDiagnostic(record);
            if (Option.isSome(result)) {
                const { filename, start, message, code, type } = result.value;
                const file = filename && workspaceFile(root, cwd, filename);
                if (file) {
                    diagnostics.push({
                        tool,
                        rule:
                            code === undefined
                                ? type.toLowerCase()
                                : String(code),
                        file,
                        line: start.line + 1,
                        column: start.character + 1,
                        message,
                    });
                    continue;
                }
            }
        }
        if (cwd && record?.startsWith("COMPLETED ")) continue;
        raw.push(row);
    }
    return { diagnostics, raw: raw.join("\n") };
}

const outputLimit = 64 * 1024;
const truncation = "\n[output truncated]";

export function commandFailure(
    root: string,
    name: string,
    format: Format,
    { code, stdout, stderr }: CommandResult,
) {
    const parse =
        format === "tsc"
            ? parseTsc
            : format === "svelte-check"
              ? parseSvelte
              : undefined;
    const streams = [stdout, stderr].map((text) =>
        parse ? parse(root, name, text) : { diagnostics: [], raw: text },
    );
    const raw = streams
        .map(({ raw }) => raw.trim())
        .filter(Boolean)
        .join("\n");
    const bytes = Buffer.from(raw);
    const output =
        bytes.length <= outputLimit
            ? raw
            : new TextDecoder().decode(
                  bytes.subarray(0, outputLimit - truncation.length),
                  { stream: true },
              ) + truncation;
    return {
        diagnostics: streams.flatMap(({ diagnostics }) => diagnostics),
        violation: { name, code, output },
    };
}
