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
