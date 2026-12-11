import { defineRule } from "@oxlint/plugins";

export default defineRule({
    meta: {
        type: "suggestion",
        docs: { description: "Require a reason after suppression directives." },
    },
    create(context) {
        return {
            Program() {
                for (const comment of context.sourceCode.getAllComments()) {
                    if (
                        !/^\s*\*?\s*(?:(?:oxlint|eslint)-disable(?:-next-line|-line)?\b|@ts-expect-error\b)/u.test(
                            comment.value,
                        )
                    )
                        continue;
                    if (/--\s*\S/u.test(comment.value)) continue;
                    context.report({
                        loc: comment.loc,
                        message: "Add a reason after -- to this suppression.",
                    });
                }
            },
        };
    },
});
