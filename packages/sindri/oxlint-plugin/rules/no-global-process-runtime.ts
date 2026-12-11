import { defineRule } from "@oxlint/plugins";

import { matches, option, runner, stringArray } from "../shared.ts";

export default defineRule({
    meta: {
        type: "problem",
        docs: { description: "Keep Effect runtime creation in host files." },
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
            matches(
                context.filename,
                stringArray(option(context.options, "allow")),
            )
        )
            return {};
        return {
            CallExpression(node) {
                const name = runner(node.callee);
                if (name)
                    context.report({
                        node,
                        message: `Keep ${name} in an allowed host file.`,
                    });
            },
        };
    },
});
