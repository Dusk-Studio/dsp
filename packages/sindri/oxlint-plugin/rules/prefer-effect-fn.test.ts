import { describe, it } from "vitest";

import { expectLint } from "../test-harness.ts";

describe("prefer-effect-fn", () => {
    it.each([
        ["an arrow", "export const read = () => E.gen(body)"],
        [
            "a piped declaration",
            "export function read() { return E.gen(body).pipe(E.asVoid); }",
        ],
        [
            "a function expression",
            "export const read = function() { return E.gen(body); }",
        ],
        ["a class field", "export class Files { read = () => E.gen(body); }"],
        ["a method", "export class Files { read() { return E.gen(body); } }"],
        [
            "a service member named like a callback",
            "export const service = Service.of({ onNone: () => E.gen(body) });",
        ],
    ])("reports a reusable generator wrapped in %s", (_, source) =>
        expectLint(
            "prefer-effect-fn",
            `import * as E from "effect/Effect"; ${source}`,
            true,
        ),
    );
    it.each([
        'import { Effect as E } from "effect"; export const read = () => E.gen(body);',
        'import { gen as run } from "effect/Effect"; export const read = () => run(body);',
    ])("recognizes aliased imports in %s", (source) =>
        expectLint("prefer-effect-fn", source, true),
    );
    it("allows inline programs, callbacks and explicit function constructors", () =>
        expectLint(
            "prefer-effect-fn",
            `
          import * as Effect from "effect/Effect";
          export const read = Effect.fn("Files.read")(body);
          export const chunk = Effect.fnUntraced(body);
          export const program = Effect.gen(body).pipe(
            Effect.flatMap(() => Effect.gen(body)),
            Effect.catchTags({ Lost: () => Effect.gen(body) }),
          );
          export const fallback = Option.match(input, { onNone: () => Effect.gen(body) });
          export const ref = Context.Reference("Key", { defaultValue: () => Effect.gen(body) });
        `,
            false,
        ));
    it("leaves getters, setup and shadowed bindings alone", () =>
        expectLint(
            "prefer-effect-fn",
            `
          import * as Effect from "effect/Effect";
          export class Files { get read() { return Effect.gen(body); } }
          export function setup() { prepare(); return Effect.gen(body); }
          export function local(Effect) { return Effect.gen(body); }
        `,
            false,
        ));
});
