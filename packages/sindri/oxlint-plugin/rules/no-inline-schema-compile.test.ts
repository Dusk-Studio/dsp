import { describe, it } from "vitest";

import { expectLint } from "../test-harness.ts";

describe("no-inline-schema-compile", () => {
    it.each([
        "Schema.decodeUnknownEffect(User)",
        "Schema.encodeSync(Schema.Struct({ name: Schema.String }))",
        "Schema.is(Schema.fromJsonString(User))",
        'Schema["asserts"](Models.User)',
    ])("reports %s rebuilt for each input", (compiler) =>
        expectLint(
            "no-inline-schema-compile",
            `import { Schema } from "effect"; export const parse = input => ${compiler}(input);`,
            true,
        ),
    );
    it("allows module initialization, factories and runtime schemas", () =>
        expectLint(
            "no-inline-schema-compile",
            `
           import { Schema } from "effect";
           export const initial = Schema.decodeSync(User)(input);
           const parse = Schema.decodeUnknownEffect(User);
           export const read = value => parse(value);
           export function make() { return Schema.decodeSync(User); }
           export const dynamic = (schema, value) => Schema.decodeSync(Schema.fromJsonString(schema))(value);
           export const check = (schema, value) => Schema.is(schema)(value);
           export const checkMember = (target, value) => Schema.is(target.input)(value);
           export const transform = () => Schema.encode(options)(value);
        `,
            false,
        ));
});
