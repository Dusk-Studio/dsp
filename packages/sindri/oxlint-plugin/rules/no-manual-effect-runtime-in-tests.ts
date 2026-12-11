import { defineRule } from "@oxlint/plugins";

import { isTestFile, matches, option, runner } from "../shared.ts";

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
        let allowed = 0;
        if (typeof ceilings === "object" && ceilings !== null)
            for (const [glob, count] of Object.entries(ceilings))
                if (
                    typeof count === "number" &&
                    matches(context.filename, [glob])
                )
                    allowed = Math.max(allowed, count);
        let count = 0;
        return {
            CallExpression(node) {
                const name = runner(node.callee);
                if (name && ++count > allowed)
                    context.report({
                        node,
                        message: `Do not use ${name} in tests; use a test layer.`,
                    });
            },
        };
    },
});
