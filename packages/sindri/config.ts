import { Schema } from "effect";

export const configText = Schema.String.check(
    Schema.makeFilter(
        (value) => value.trim().length > 0 || "expected a nonempty string",
    ),
);
const exceptionPath = configText.check(
    Schema.makeFilter(
        (value) =>
            (!value.includes("\\") &&
                !/[*?]/.test(value) &&
                value
                    .split("/")
                    .every(
                        (part) => part !== "" && part !== "." && part !== "..",
                    )) ||
            "expected an exact workspace-relative file path",
    ),
);
const exception = Schema.Struct({
    rule: configText.check(
        Schema.makeFilter((rule) =>
            rule === "sindri/local-path"
                ? "use quality.localPathExceptions for path fixtures"
                : rule !== "sindri/owner-cycle" ||
                  "use .sindri-owner-cycles for exact cyclic imports",
        ),
    ),
    files: Schema.Record(
        exceptionPath,
        Schema.Int.check(Schema.isGreaterThan(0)),
    ).check(
        Schema.makeFilter(
            (files) =>
                Object.keys(files).length > 0 ||
                "expected at least one counted file",
        ),
    ),
    reason: configText,
});

export const qualityConfigSchema = Schema.Struct({
    oxlint: Schema.optionalKey(
        Schema.Struct({
            typeAware: Schema.optionalKey(Schema.Literal(true)),
            reportUnusedDisableDirectives: Schema.optionalKey(
                Schema.Literals(["error", "warn"]),
            ),
        }),
    ),
    commands: Schema.optionalKey(
        Schema.Array(
            Schema.Struct({
                name: configText,
                format: Schema.optionalKey(
                    Schema.Literals(["tsc", "svelte-check"]),
                ),
                command: Schema.NonEmptyArray(Schema.String).check(
                    Schema.makeFilter(
                        (command) =>
                            command[0].trim().length > 0 ||
                            "expected an executable",
                    ),
                ),
            }),
        ),
    ),
    localPathExceptions: Schema.optionalKey(Schema.Array(exceptionPath)),
    exceptions: Schema.optionalKey(Schema.Array(exception)),
});

export type QualityConfig = typeof qualityConfigSchema.Type;

export interface Diagnostic {
    tool: string;
    rule: string;
    severity?: "warning" | "error";
    file: string;
    line: number;
    column?: number;
    message: string;
    importChain?: string[];
}

export type KeyedDiagnostic = Diagnostic & { checkKey: string };
