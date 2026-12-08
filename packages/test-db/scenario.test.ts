import { Effect } from "effect";
import { expect, it } from "vitest";

import { assertTestTarget } from "./index.ts";
import { scenarioTemplateName } from "./scenario.ts";
import { withDatabase } from "./target.ts";

it.each([
    ["long template", "tessera_financial_reads_branch_experiment_test", "x"],
    ["long scenario", "app_test", "ledger".repeat(12)],
    ["multibyte scenario", "app_test", `${"a".repeat(27)}${"🧪".repeat(20)}`],
    ["short multibyte scenario", "app_test", "café"],
])(
    "generates valid template and build names for a %s",
    (_, template, scenario) => {
        const url = "postgresql://localhost:5432/postgres";
        const name = scenarioTemplateName(template, scenario, "0123456789ab");
        for (const database of [name, `${name}_b`]) {
            expect(Buffer.byteLength(database)).toBeLessThanOrEqual(63);
            const target = Effect.runSync(
                assertTestTarget({
                    nodeEnv: "test",
                    url: withDatabase(url, database),
                }),
            );
            expect(target.database).toBe(database);
        }
        expect(name).toMatch(/_test_[a-f0-9]{8}_0123456789ab$/);
    },
);

it("keeps a full scenario template name when its build name is 63 bytes", () => {
    const scenario = "a".repeat(37);
    const name = scenarioTemplateName("app_test", scenario, "0123456789ab");

    expect(name).toBe(`app_test_s_${scenario}_0123456789ab`);
    expect(Buffer.byteLength(`${name}_b`)).toBe(63);
});
