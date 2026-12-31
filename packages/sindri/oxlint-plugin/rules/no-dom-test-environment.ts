import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { constantResolver, getPropertyName } from "./utils.ts";

const DOM_ENVIRONMENT_PACKAGE = /^(?:jsdom|happy-dom)(?:\/|$)/u;
const MESSAGE =
    "Run DOM tests in a real browser. Remove the environment pragma, emulator config or import.";

export default defineRule({
    meta: {
        type: "problem",
        docs: {
            description:
                "Reject per-file Vitest environments, DOM emulator imports and emulator test configs.",
        },
    },
    create(context) {
        const config =
            /(?:^|[/\\])vite(?:st)?(?:\.[^./\\]+)*\.config\.[cm]?[jt]s$/u.test(
                context.filename,
            );
        const resolve = constantResolver(context.sourceCode);
        const checkImport = (source: ESTree.Node | null) => {
            if (source === null) return;
            const value =
                source.type === "Literal"
                    ? source.value
                    : source.type === "TemplateLiteral" &&
                        source.expressions.length === 0
                      ? source.quasis[0]?.value.cooked
                      : undefined;
            if (
                typeof value === "string" &&
                DOM_ENVIRONMENT_PACKAGE.test(value)
            ) {
                context.report({ node: source, message: MESSAGE });
            }
        };

        return {
            Program() {
                for (const comment of context.sourceCode.getAllComments()) {
                    if (/@vitest-environment\b/u.test(comment.value)) {
                        context.report({ loc: comment.loc, message: MESSAGE });
                    }
                }
            },
            Property(node) {
                if (
                    !config ||
                    !Option.contains(getPropertyName(node.key), "test")
                )
                    return;
                const test = resolve(node.value);
                if (test?.type !== "ObjectExpression") return;
                for (const prop of test.properties) {
                    if (
                        prop.type !== "Property" ||
                        !Option.contains(getPropertyName(prop.key), "environment")
                    )
                        continue;
                    checkImport(resolve(prop.value) ?? null);
                }
            },
            ImportDeclaration: (node) => checkImport(node.source),
            ImportExpression: (node) => checkImport(node.source),
            ExportNamedDeclaration: (node) => checkImport(node.source),
            ExportAllDeclaration: (node) => checkImport(node.source),
            TSExternalModuleReference: (node) => checkImport(node.expression),
            CallExpression(node) {
                if (
                    node.callee.type === "Identifier" &&
                    node.callee.name === "require"
                ) {
                    checkImport(node.arguments[0] ?? null);
                }
            },
        };
    },
});
