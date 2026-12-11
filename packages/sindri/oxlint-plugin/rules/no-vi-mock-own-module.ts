import { defineRule } from "@oxlint/plugins";

import { isTestFile, option, stringArray } from "../shared.ts";

export default defineRule({
    meta: {
        type: "problem",
        docs: { description: "Do not mock the project's own modules." },
        schema: [
            {
                type: "object",
                properties: {
                    ownPrefixes: { type: "array", items: { type: "string" } },
                },
                additionalProperties: false,
            },
        ],
    },
    create(context) {
        if (!isTestFile(context.filename)) return {};
        const prefixes = stringArray(option(context.options, "ownPrefixes"));
        return {
            CallExpression(node) {
                const callee = node.callee;
                const input = node.arguments[0];
                const arg =
                    input?.type === "ImportExpression" ? input.source : input;
                if (
                    callee.type !== "MemberExpression" ||
                    callee.object.type !== "Identifier" ||
                    callee.object.name !== "vi" ||
                    callee.property.type !== "Identifier" ||
                    callee.property.name !== "mock" ||
                    callee.computed ||
                    !arg ||
                    arg.type !== "Literal" ||
                    typeof arg.value !== "string"
                )
                    return;
                if (
                    arg.value.startsWith("./") ||
                    arg.value.startsWith("../") ||
                    prefixes.some((prefix) => arg.value.startsWith(prefix))
                )
                    context.report({
                        node,
                        message: "Do not mock the project's own module.",
                    });
            },
        };
    },
});
