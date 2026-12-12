import { defineRule, type ESTree } from "@oxlint/plugins";

const isConstAssertion = (typeAnnotation: ESTree.TSType | undefined): boolean =>
    typeAnnotation?.type === "TSTypeReference" &&
    typeAnnotation.typeName.type === "Identifier" &&
    typeAnnotation.typeName.name === "const";

export default defineRule({
    meta: {
        type: "problem",
        docs: {
            description:
                "Disallow type assertions (`as T` and `<T>x`) except `as const`.",
        },
    },
    create(context) {
        const message =
            "Avoid type assertions; decode with Schema or narrow the value instead. Only `as const` is allowed.";
        return {
            TSAsExpression(node) {
                if (isConstAssertion(node.typeAnnotation)) return;
                context.report({ node, message });
            },
            TSTypeAssertion(node) {
                if (isConstAssertion(node.typeAnnotation)) return;
                context.report({ node, message });
            },
        };
    },
});
