import { readFile, writeFile } from "node:fs/promises";

import { Schema } from "effect";
import { format } from "oxfmt";

import { mimirConfig } from "./config.ts";

const filename = "mimir.schema.json";

const decodeFormatterOptions = Schema.decodePromise(
    Schema.fromJsonString(
        Schema.Struct({
            printWidth: Schema.Int,
            tabWidth: Schema.Int,
        }),
    ),
);

export async function renderMimirJsonSchema(): Promise<string> {
    const { schema, definitions } = Schema.toJsonSchemaDocument(mimirConfig, {
        onExcessProperty: "error",
        generateDescriptions: false,
    });
    const json = JSON.stringify({
        $schema: "https://json-schema.org/draft/2020-12/schema",
        title: "Mimir project config",
        description:
            "Group names and module ids must be unique. The runtime codec checks uniqueness.",
        ...schema,
        $defs: definitions,
    });
    const formatterOptions = await decodeFormatterOptions(
        await readFile(new URL("../../.oxfmtrc.json", import.meta.url), "utf8"),
    );
    const { code, errors } = await format(filename, json, formatterOptions);
    if (errors.length)
        throw new Error(errors.map((error) => error.message).join("\n"));
    return code;
}

if (import.meta.main)
    await writeFile(
        new URL(filename, import.meta.url),
        await renderMimirJsonSchema(),
    );
