import { Data, Schema } from "effect";
import picomatch from "picomatch";

import { configText } from "./config.ts";

const strings = Schema.Array(configText).pipe(Schema.mutable);
const sourceLayer = Schema.Struct({
    name: configText.check(
        Schema.makeFilter(
            (name) => name !== "unassigned" || "reserved layer name",
        ),
    ),
    files: strings,
    mayImport: Schema.optionalKey(strings),
});

export const sourceConfigSchema = Schema.Struct({
    roots: Schema.optionalKey(strings),
    owners: Schema.optionalKey(strings),
    layers: Schema.optionalKey(
        Schema.Array(sourceLayer).check(
            Schema.makeFilter((layers) => {
                const names = new Set<string>();
                for (const [index, layer] of layers.entries()) {
                    if (names.has(layer.name))
                        return {
                            path: [index, "name"],
                            issue: "duplicate layer name",
                        };
                    names.add(layer.name);
                }
                for (const [index, layer] of layers.entries())
                    for (const [target, name] of (
                        layer.mayImport ?? []
                    ).entries())
                        if (!names.has(name))
                            return {
                                path: [index, "mayImport", target],
                                issue: "unknown layer",
                            };
                return undefined;
            }),
        ),
    ),
    restricted: Schema.optionalKey(
        Schema.Array(Schema.Struct({ module: configText, allow: strings })),
    ),
    generated: Schema.optionalKey(strings),
    exports: Schema.optionalKey(Schema.Boolean),
});

export type SourceLayer = typeof sourceLayer.Type;
export type SourceFacts = typeof sourceConfigSchema.Type;

export class SourceConfigError extends Data.TaggedError("SourceConfigError")<{
    message: string;
    path: "source.layers" | "source.owners";
}> {}

export function assignLayer(
    file: string,
    layers: readonly SourceLayer[],
): string {
    const matches = layers.filter((layer) =>
        picomatch(layer.files, { dot: true })(file),
    );
    if (matches.length > 1)
        throw new SourceConfigError({
            message: `Ambiguous source.layers: ${file} matches ${matches.map((l) => l.name).join(", ")}`,
            path: "source.layers",
        });
    return matches[0]?.name ?? "unassigned";
}
