import { Effect, Schema } from "effect";

import { configText, qualityConfigSchema } from "./config.ts";
import { sourceConfigSchema } from "./layers.ts";

export const sindriConfigSchema = Schema.Struct({
    project: Schema.Struct({ name: configText }),
    source: Schema.optionalKey(sourceConfigSchema),
    quality: qualityConfigSchema.pipe(
        Schema.withDecodingDefault(Effect.succeed({})),
    ),
});

export type SindriConfig = typeof sindriConfigSchema.Encoded;
export type ValidatedSindriConfig = typeof sindriConfigSchema.Type;

export interface SindriContext {
    root: string;
    file: string;
    config: ValidatedSindriConfig;
}
