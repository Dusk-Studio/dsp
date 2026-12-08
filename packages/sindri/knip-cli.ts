import { readFileSync } from "node:fs";

const entry = import.meta.resolve("knip");
const { version }: { version: string } = JSON.parse(
    readFileSync(new URL("../package.json", entry), "utf8"),
);

try {
    // Knip 6.45.1 has no public plugin registration API. Use its wrapper parser
    // so workspace binary ownership and child config arguments stay with Knip.
    const plugins: unknown = await import(new URL("./plugins.js", entry).href);
    if (
        typeof plugins !== "object" ||
        plugins === null ||
        !("pluginArgsMap" in plugins) ||
        !(plugins.pluginArgsMap instanceof Map)
    )
        throw new Error("pluginArgsMap is not a Map");
    plugins.pluginArgsMap.set("dsp-heavy", [
        "dsp-heavy",
        {
            // dsp-heavy has no wrapper options: every argument belongs to the child.
            fromArgs: (_parsed: unknown, args: string[]) => args,
        },
    ]);
} catch (cause) {
    throw new Error(
        `Knip ${version}: missing argument-parser seam dist/plugins.js#pluginArgsMap; re-check Sindri's dsp-heavy integration before upgrading Knip`,
        { cause },
    );
}

await import(new URL("../bin/knip.js", entry).href);
