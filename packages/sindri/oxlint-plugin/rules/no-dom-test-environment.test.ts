import { it } from "vitest";

import { expectLint } from "../test-harness.ts";

const rule = "no-dom-test-environment";

const pragma = "@vitest-environment";

it.each([
    `// ${pragma} jsdom`,
    `/** ${pragma} node */`,
    'import "jsdom/lib/api.js"',
    'import("happy-dom")',
    "import(`jsdom`)",
    'require("jsdom")',
    'import dom = require("happy-dom")',
    'export * from "happy-dom"',
])("rejects per-file environments and DOM emulators — %s", (source) =>
    expectLint(rule, source, true),
);

it("allows browser tests, similar package names and pragma text in fixtures", () =>
    expectLint(
        rule,
        `import "vitest/browser"; import "jsdom-helper"; const fixture = "// ${pragma} jsdom";`,
        false,
    ));

it.each([
    [
        "scripts/vitest.unit.config.ts",
        'export default defineConfig({test:{projects:[{test:{environment: "happy-dom"}}]}})',
    ],
    [
        "vitest.config.mts",
        'const test = {environment: "jsdom"}; const config = { test }; export default config',
    ],
    [
        "vite.config.ts",
        'const env = "happy-dom"; export default {test:{environment:env}}',
    ],
    [
        "vitest.browser.config.ts",
        'export default defineProject({ test: { "environment": `jsdom` } })',
    ],
])("rejects a DOM emulator selected by %s", (file, source) =>
    expectLint(rule, source, true, [], file),
);

it("leaves unrelated environment fields and browser projects alone", () =>
    expectLint(
        rule,
        'export default defineConfig({environment:"happy-dom",test:{environment:"node",env:{environment:"jsdom"},browser:{enabled:true}}})',
        false,
        [],
        "scripts/vitest.unit.config.ts",
    ));
