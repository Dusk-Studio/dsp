import { defineRule } from "@oxlint/plugins";

import { isTestFile, matches, option, stringArray } from "../shared.ts";

export default defineRule({
    meta: {
        type: "problem",
        docs: { description: "Keep raw inserts in persistence tests." },
        schema: [
            {
                type: "object",
                properties: {
                    allow: { type: "array", items: { type: "string" } },
                },
                additionalProperties: false,
            },
        ],
    },
    create(context) {
        if (
            !isTestFile(context.filename) ||
            matches(
                context.filename,
                stringArray(option(context.options, "allow")),
            )
        )
            return {};
        const message =
            "Use the owning workflow instead of a raw insert in this test.";
        return {
            CallExpression(node) {
                const callee = node.callee;
                if (
                    callee.type === "MemberExpression" &&
                    ((callee.property.type === "Identifier" &&
                        !callee.computed &&
                        callee.property.name === "insert") ||
                        (callee.property.type === "Literal" &&
                            callee.property.value === "insert"))
                )
                    context.report({ node, message });
            },
            Literal(node) {
                if (
                    typeof node.value === "string" &&
                    /\binsert\s+into\b/iu.test(node.value)
                )
                    context.report({ node, message });
            },
            TemplateElement(node) {
                if (/\binsert\s+into\b/iu.test(node.value.raw))
                    context.report({ node, message });
            },
        };
    },
});
