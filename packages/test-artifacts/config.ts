import { Schema } from "effect";

import { text } from "./fields.ts";

const group = Schema.Struct({
    name: text,
    kind: Schema.Literals(["unit", "db", "browser"]),
}).annotate({ identifier: "group" });

const module = Schema.Struct({
    id: text.check(
        Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/u),
        Schema.isPattern(/^(?!other$)/u, {
            message: "Module id other is reserved",
        }),
    ),
    name: text,
    globs: Schema.Array(text).check(Schema.isNonEmpty()),
}).annotate({ identifier: "module" });

export const mimirConfig = Schema.Struct({
    $schema: Schema.optionalKey(Schema.String),
    project: text,
    name: text,
    groups: Schema.Array(group).check(
        Schema.isNonEmpty(),
        Schema.makeFilter(
            (groups) =>
                new Set(groups.map((item) => item.name)).size === groups.length ||
                "Group names must be unique",
        ),
    ),
    modules: Schema.Array(module).check(
        Schema.makeFilter(
            (modules) =>
                new Set(modules.map((item) => item.id)).size === modules.length ||
                "Module ids must be unique",
        ),
    ),
});

export type MimirConfig = typeof mimirConfig.Type;
