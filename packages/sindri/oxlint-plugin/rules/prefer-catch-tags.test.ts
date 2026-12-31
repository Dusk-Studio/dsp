import { describe, it } from "vitest";

import { expectLint } from "../test-harness.ts";

describe("prefer-catch-tags", () => {
    it.each(["Effect", "Eff"])("reports %s.catchTag even for one tag", (name) =>
        expectLint(
            "prefer-catch-tags",
            `import * as ${name} from "effect/Effect"; export const recover = ${name}.catchTag("Lost", retry);`,
            true,
        ),
    );
    it("checks Effect imported from the barrel", () =>
        expectLint(
            "prefer-catch-tags",
            'import { Effect as Fx } from "effect"; Fx.catchTag("Lost", retry)',
            true,
        ));
    it("reports renamed imports before the alias gets comfortable", () =>
        expectLint(
            "prefer-catch-tags",
            'import { catchTag as recover } from "effect/Effect"; export { recover };',
            true,
        ));
    it("allows catchTags and leaves other namespaces and shadowed locals alone", () =>
        expectLint(
            "prefer-catch-tags",
            `
          import * as Effect from "effect/Effect";
          import * as Stream from "effect/Stream";
          export const recover = Effect.catchTags({ Lost: retry });
          export const stream = Stream.catchTag("Lost", retry);
          export function local(Effect) { return Effect.catchTag("Lost", retry); }
        `,
            false,
        ));
});
