import { defineRule, type ESTree } from "@oxlint/plugins";

const MESSAGE = "Use `Effect.catchTags({ Tag: handler })`, even for one tag.";

export default defineRule({
    meta: {
        type: "suggestion",
        docs: {
            description: "Require `Effect.catchTags` over `Effect.catchTag`.",
        },
    },
    create(context) {
        const isEffectNamespace = (identifier: ESTree.IdentifierReference) => {
            let scope = context.sourceCode.getScope(identifier);
            while (true) {
                const variable = scope.set.get(identifier.name);
                if (variable !== undefined) {
                    return variable.defs.some(
                        (def) =>
                            def.type === "ImportBinding" &&
                            def.parent?.type === "ImportDeclaration" &&
                            ((def.node.type === "ImportNamespaceSpecifier" &&
                                def.parent.source.value === "effect/Effect") ||
                                (def.parent.source.value === "effect" &&
                                    def.node.type === "ImportSpecifier" &&
                                    def.node.imported.type === "Identifier" &&
                                    def.node.imported.name === "Effect")),
                    );
                }
                if (scope.upper === null) return false;
                scope = scope.upper;
            }
        };

        return {
            ImportDeclaration(node) {
                if (node.source.value !== "effect/Effect") return;
                for (const specifier of node.specifiers) {
                    if (
                        specifier.type === "ImportSpecifier" &&
                        (specifier.imported.type === "Identifier"
                            ? specifier.imported.name
                            : specifier.imported.value) === "catchTag"
                    ) {
                        context.report({ node: specifier, message: MESSAGE });
                    }
                }
            },
            MemberExpression(node) {
                if (
                    !node.computed &&
                    node.object.type === "Identifier" &&
                    node.property.type === "Identifier" &&
                    node.property.name === "catchTag" &&
                    isEffectNamespace(node.object)
                ) {
                    context.report({ node, message: MESSAGE });
                }
            },
        };
    },
});
