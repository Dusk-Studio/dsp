import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vitest";

import { toolFixture } from "./tool-fixture.ts";

it.live(
    "Knip keeps real Effect schemas and reports ordinary exports wearing the same name tag",
    () =>
        Effect.gen(function* () {
            const {
                fs,
                path: { join, resolve },
                cwd,
                run: invoke,
            } = yield* toolFixture("sindri-schemas-");
            const sindri = resolve(import.meta.dirname, "..");
            yield* fs.makeDirectory(join(cwd, "node_modules/@dusk"), {
                recursive: true,
            });
            yield* fs.symlink(sindri, join(cwd, "node_modules/@dusk/sindri"));
            yield* fs.symlink(
                join(sindri, "node_modules/effect"),
                join(cwd, "node_modules/effect"),
            );
            const write = (file: string, text: string) =>
                fs.writeFileString(join(cwd, file), text);
            yield* write("package.json", '{"name":"fixture","type":"module"}');
            yield* write(
                "tsconfig.json",
                '{"compilerOptions":{"module":"NodeNext","strict":true}}',
            );
            yield* write(
                "knip.json",
                '{"entry":["index.ts"],"project":["*.ts"]}',
            );
            yield* write("index.ts", 'import "./models.ts";');
            const models = `import { Schema } from "effect";
export const Invoice = Schema.Struct({ id: Schema.String });
export const Copy = Invoice;
export { Invoice as Alias };
export class Draft extends Schema.Class<Draft>("Draft")({ id: Schema.Int }) {}
`;
            const run = Effect.fn("runKnip")(function* (source: string) {
                yield* write("models.ts", source);
                const result = yield* invoke("bun", [
                    join(sindri, "knip-cli.ts"),
                    "--exports",
                    "--reporter",
                    "json",
                    "--no-progress",
                ]);
                expect(result.status, result.stderr).not.toBe(2);
                return { code: result.status, report: JSON.parse(result.stdout) };
            });
            const baseline = yield* run(models);
            expect(baseline.code).toBe(1);
            expect(baseline.report.issues).toMatchObject([
                {
                    file: "models.ts",
                    exports: expect.arrayContaining([
                        expect.objectContaining({ name: "Draft" }),
                    ]),
                    duplicates: [[{ name: "Invoice" }, { name: "Copy" }]],
                },
            ]);
            yield* write(
                "knip.json",
                '{"entry":["index.ts"],"project":["*.ts"],"preprocessor":"@dusk/sindri/knip-schemas"}',
            );
            expect(yield* run(models)).toEqual({
                code: 0,
                report: { issues: [] },
            });
            const result = yield* run(
                models +
                    `
export const InvoiceSchema = { "~effect/Schema/Schema": "wrong" } as const;
export type Missing = string;
export const unused = 1;
export const duplicate: unknown = Draft;
`,
            );
            expect(result.code).toBe(1);
            expect(result.report.issues).toMatchObject([
                {
                    file: "models.ts",
                    exports: [
                        { name: "InvoiceSchema" },
                        { name: "unused" },
                        { name: "duplicate" },
                    ],
                    types: [{ name: "Missing" }],
                    duplicates: [[{ name: "Draft" }, { name: "duplicate" }]],
                },
            ]);
        }).pipe(Effect.provide(NodeServices.layer)),
);
