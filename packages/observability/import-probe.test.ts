import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { assert, it } from "@effect/vitest";

it.each(["policy", "operation"])(
    "imports /%s without live exporters",
    (entry) => {
        const source = `
import { registerHooks } from "node:module";
const loaded = new Set();
registerHooks({ resolve(specifier, context, next) {
    const result = next(specifier, context);
    if (specifier === "effect/observability" || specifier.startsWith("effect/observability/") ||
        specifier.startsWith("@opentelemetry/") || specifier.startsWith("@effect/opentelemetry") ||
        /\\/observability\\/live\\.ts$/.test(result.url) ||
        /\\/effect\\/(?:dist|src)\\/observability(?:\\/|\\.)/.test(result.url)) {
        throw new Error("Exporter reached: " + specifier);
    }
    loaded.add(result.url);
    return result;
}});
await import("@dusk/observability/${entry}");
if (${entry === "policy"} && [...loaded].some((url) => /\\/node_modules\\/effect\\//.test(url))) {
    throw new Error("Pure policy reached Effect");
}
console.log("PURE_IMPORT_OK");
`;
        const child = spawnSync(
            process.execPath,
            ["--input-type=module", "--eval", source],
            {
                cwd: fileURLToPath(new URL(".", import.meta.url)),
                encoding: "utf8",
                timeout: 10_000,
            },
        );
        assert.strictEqual(child.status, 0, child.stderr);
        assert.include(child.stdout, "PURE_IMPORT_OK");
    },
);
