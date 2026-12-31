import { defineRule } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { isTestFile, matches, option } from "./shared.ts";
import { getPropertyName, unwrapExpression } from "./utils.ts";

const EFFECT_RUNTIME_METHODS = new Set([
    "runCallback",
    "runCallbackWith",
    "runFork",
    "runForkWith",
    "runPromise",
    "runPromiseExit",
    "runPromiseExitWith",
    "runPromiseWith",
    "runSync",
    "runSyncExit",
    "runSyncExitWith",
    "runSyncWith",
]);

const runner = (callee: unknown) => {
    const member = unwrapExpression(callee);
    if (Option.isNone(member) || member.value.type !== "MemberExpression") return;
    const { object, property, computed } = member.value;
    if (computed && property.type !== "Literal") return;
    const owner = unwrapExpression(object);
    const method = getPropertyName(property);
    if (
        Option.isNone(owner) ||
        owner.value.type !== "Identifier" ||
        Option.isNone(method)
    )
        return;
    if (owner.value.name === "Effect" && EFFECT_RUNTIME_METHODS.has(method.value))
        return `Effect.${method.value}`;
    if (owner.value.name === "ManagedRuntime" && method.value === "make")
        return "ManagedRuntime.make";
};

export default defineRule({
    meta: {
        type: "problem",
        docs: {
            description: "Use test layers instead of manual Effect runtimes.",
        },
        schema: [
            {
                type: "object",
                properties: {
                    maxOccurrences: { type: "integer", minimum: 0 },
                    ceilings: {
                        type: "object",
                        additionalProperties: { type: "integer", minimum: 0 },
                    },
                },
                additionalProperties: false,
            },
        ],
    },
    create(context) {
        if (!isTestFile(context.filename)) return {};
        const ceilings = option(context.options, "ceilings");
        let matched: number | undefined;
        if (typeof ceilings === "object" && ceilings !== null)
            for (const [glob, count] of Object.entries(ceilings))
                if (
                    typeof count === "number" &&
                    matches(context.filename, [glob])
                )
                    matched = Math.max(matched ?? 0, count);
        const limit = option(context.options, "maxOccurrences");
        const allowed =
            typeof limit === "number"
                ? Math.min(limit, matched ?? limit)
                : (matched ?? 0);
        let count = 0;
        return {
            CallExpression(node) {
                const name = runner(node.callee);
                if (name && ++count > allowed)
                    context.report({
                        node,
                        message: `Replace ${name} with @effect/vitest it.effect and test layers.`,
                    });
            },
        };
    },
});
