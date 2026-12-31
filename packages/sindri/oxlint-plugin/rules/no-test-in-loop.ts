import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { isTestFile, matches, option, stringArray } from "./shared.ts";
import { getPropertyName, importSource, unwrapExpression } from "./utils.ts";

const WITHOUT_EACH = new Set([
    "node:test",
    "@playwright/test",
    "playwright/test",
]);
const TEST_FUNCTIONS = new Set(["describe", "it", "suite", "test"]);
const EACH_CAPABLE_MODIFIERS = new Set(["effect", "live"]);
const LOOPS = new Set(["ForStatement", "ForInStatement", "ForOfStatement"]);
const FUNCTIONS = new Set([
    "ArrowFunctionExpression",
    "FunctionExpression",
    "FunctionDeclaration",
]);

const testCallName = (callee: unknown): Option.Option<string> => {
    const expression = unwrapExpression(callee);
    if (Option.isNone(expression)) return Option.none();

    if (expression.value.type === "Identifier") {
        return TEST_FUNCTIONS.has(expression.value.name)
            ? Option.some(expression.value.name)
            : Option.none();
    }

    if (expression.value.type !== "MemberExpression") return Option.none();
    const object = unwrapExpression(expression.value.object);
    const property = getPropertyName(expression.value.property);
    if (Option.isNone(object) || Option.isNone(property)) return Option.none();
    if (!EACH_CAPABLE_MODIFIERS.has(property.value)) return Option.none();
    if (
        object.value.type !== "Identifier" ||
        !TEST_FUNCTIONS.has(object.value.name)
    ) {
        return Option.none();
    }
    return Option.some(`${object.value.name}.${property.value}`);
};

const isInsideLoop = (node: ESTree.Node): boolean => {
    let current = node.parent;
    while (current) {
        if (LOOPS.has(current.type)) return true;
        if (FUNCTIONS.has(current.type)) return false;
        current = current.parent;
    }
    return false;
};

export default defineRule({
    meta: {
        type: "suggestion",
        schema: [
            {
                type: "object",
                properties: {
                    playwright: { type: "array", items: { type: "string" } },
                },
                additionalProperties: false,
            },
        ],
        docs: {
            description:
                "Disallow declaring tests inside a for loop; use it.each / it.effect.each / describe.each instead.",
        },
    },
    create(context) {
        if (!isTestFile(context.filename)) return {};
        const playwright = stringArray(option(context.options, "playwright"));

        return {
            CallExpression(node) {
                const name = testCallName(node.callee);
                if (Option.isNone(name)) return;
                if (!isInsideLoop(node)) return;

                const callee = node.callee;
                const root =
                    callee.type === "MemberExpression" ? callee.object : callee;
                if (root.type === "Identifier") {
                    const source = importSource(context.sourceCode, root);
                    if (source && WITHOUT_EACH.has(source)) return;
                    if (
                        root.name === "test" &&
                        source !== "vitest" &&
                        source !== "@effect/vitest" &&
                        matches(context.filename, playwright)
                    )
                        return;
                }
                context.report({
                    node: node.callee,
                    message: `Move ${name.value} out of the loop. Use ${name.value}.each(cases)(name, …).`,
                });
            },
        };
    },
});
