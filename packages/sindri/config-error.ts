import { Data, SchemaIssue, type Schema } from "effect";

export class ConfigError extends Data.TaggedError("ConfigError")<{
    message: string;
    file: string;
    path: string;
    cause?: unknown;
}> {
    readonly code = "CONFIG_ERROR";

    constructor(message: string, file: string, path: string, cause?: unknown) {
        super({ message: `${file}:${path}: ${message}`, file, path, cause });
    }
}

const format = SchemaIssue.makeFormatterStandardSchemaV1({
    leafHook: (issue) =>
        issue._tag === "UnexpectedKey"
            ? "unknown key"
            : SchemaIssue.defaultLeafHook(issue),
});

export function schemaConfigError(
    file: string,
    cause: Schema.SchemaError,
): ConfigError {
    const issues = format(cause.issue).issues.map(({ path, message }) => ({
        path:
            path?.reduce<string>((name, entry) => {
                const key = typeof entry === "object" ? entry.key : entry;
                return typeof key === "number"
                    ? `${name}[${key}]`
                    : name
                      ? `${name}.${String(key)}`
                      : String(key);
            }, "") || "config",
        message,
    }));
    const [first, ...rest] = issues;
    return new ConfigError(
        first
            ? [
                  first.message,
                  ...rest.map(({ path, message }) => `${path}: ${message}`),
              ].join("\n")
            : "invalid configuration",
        file,
        first?.path ?? "config",
        cause,
    );
}
