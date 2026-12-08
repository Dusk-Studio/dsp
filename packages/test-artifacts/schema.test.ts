import { readFileSync } from "node:fs";

import { Ajv2020 } from "ajv/dist/2020.js";
import { Schema } from "effect";
import { expect, it } from "vitest";

import { renderMimirJsonSchema } from "./generate-schema.ts";
import { mimirConfig } from "./index.ts";

it("keeps the editor schema in sync with the runtime project config", async () => {
    const checkedIn = readFileSync(
        new URL("./mimir.schema.json", import.meta.url),
        "utf8",
    );
    expect(await renderMimirJsonSchema()).toBe(checkedIn);
    const validate = new Ajv2020({ strict: true }).compile(JSON.parse(checkedIn));
    const decode = Schema.decodeUnknownSync(mimirConfig, {
        onExcessProperty: "error",
    });
    const config = {
        project: "example",
        name: "Example",
        groups: [{ name: "flows", kind: "browser" }],
        modules: [
            { id: "accounts", name: "Accounts", globs: ["tests/accounts/**"] },
        ],
    };
    expect(validate(config)).toBe(true);
    expect(decode(config)).toEqual(config);
    const old = { ...config, groups: [{ name: "flows", kind: "journey" }] };
    expect(validate(old)).toBe(false);
    expect(() => decode(old)).toThrow();
});
