import { defineRule } from "@oxlint/plugins";

const directive =
    /^\s*\*?\s*@(?:ts-(?:expect-error|ignore|nocheck)|effect-diagnostics)\b/u;
const message =
    "End the suppression with `-- reason`. Name the constraint that makes the rule wrong here.";

export default defineRule({
    meta: {
        type: "problem",
        docs: { description: "Require a reason on every suppression." },
    },
    create(context) {
        const { sourceCode } = context;
        return {
            Program() {
                for (const disable of sourceCode.getDisableDirectives()
                    .directives) {
                    if (
                        disable.type !== "enable" &&
                        !disable.justification?.trim()
                    )
                        context.report({ loc: disable.node.loc, message });
                }
                for (const { value, loc } of sourceCode.getAllComments()) {
                    if (directive.test(value) && !/\s--\s+\S/u.test(value))
                        context.report({ loc, message });
                }
            },
        };
    },
});
