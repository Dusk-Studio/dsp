import { createHash } from "node:crypto";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";

import { Schema } from "effect";

const hash = (value: string) =>
    createHash("sha256").update(value).digest("hex").slice(0, 12);
const laneSchema = Schema.Struct({
    id: Schema.String,
    directory: Schema.String,
    ports: Schema.Record(Schema.String, Schema.Number),
    urls: Schema.Record(Schema.String, Schema.String),
    databaseUrl: Schema.String,
    redisUrl: Schema.String,
    credential: Schema.Struct({
        email: Schema.String,
        password: Schema.String,
        data: Schema.Record(Schema.String, Schema.String),
    }),
});
export async function readLane(directory: string) {
    return Schema.decodeUnknownSync(laneSchema)(
        JSON.parse(await readFile(join(directory, "state.json"), "utf8")),
    );
}
export async function sourceHash(paths: string[]) {
    const digest = createHash("sha256");
    async function add(path: string): Promise<void> {
        const info = await stat(path);
        digest.update(path);
        if (info.isDirectory()) {
            for (const name of (await readdir(path)).sort())
                await add(join(path, name));
        } else digest.update(await readFile(path));
    }
    for (const path of paths) await add(path);
    return digest.digest("hex").slice(0, 12);
}
export const worktreeId = async (root: string) => hash(await realpath(root));
