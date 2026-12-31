import { spawnSync } from "node:child_process";
import {
    mkdirSync,
    mkdtempDisposableSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test } from "vitest";

const sindri = fileURLToPath(new URL("../", import.meta.url));

test("Knip keeps real Effect schemas and reports ordinary exports wearing the same name tag", () => {
    using directory = mkdtempDisposableSync(join(tmpdir(), "sindri-schemas-"));
    const cwd = directory.path;
    mkdirSync(join(cwd, "node_modules/@dusk"), { recursive: true });
    symlinkSync(sindri, join(cwd, "node_modules/@dusk/sindri"), "dir");
    symlinkSync(
        join(sindri, "node_modules/effect"),
        join(cwd, "node_modules/effect"),
        "dir",
    );
    const write = (file: string, text: string) =>
        writeFileSync(join(cwd, file), text);
    write("package.json", '{"name":"fixture","type":"module"}');
    write(
        "tsconfig.json",
        '{"compilerOptions":{"module":"NodeNext","strict":true}}',
    );
    write("knip.json", '{"entry":["index.ts"],"project":["*.ts"]}');
    write("index.ts", 'import "./models.ts";');
    const models = `import { Schema } from "effect";
export const Invoice = Schema.Struct({ id: Schema.String });
export const Copy = Invoice;
export { Invoice as Alias };
export class Draft extends Schema.Class<Draft>("Draft")({ id: Schema.Int }) {}
`;
    const run = (source: string) => {
        write("models.ts", source);
        const result = spawnSync(
            "bun",
            [
                join(sindri, "knip-cli.ts"),
                "--exports",
                "--reporter",
                "json",
                "--no-progress",
            ],
            { cwd, encoding: "utf8" },
        );
        expect(result.status, result.stderr).not.toBe(2);
        return { code: result.status, report: JSON.parse(result.stdout) };
    };
    const baseline = run(models);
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
    write(
        "knip.json",
        '{"entry":["index.ts"],"project":["*.ts"],"preprocessor":"@dusk/sindri/knip-schemas"}',
    );
    expect(run(models)).toEqual({ code: 0, report: { issues: [] } });
    const result = run(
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
});
