import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { isTestFile } from "./shared.ts";
import {
    bindingDefinition,
    importSource,
    constantResolver,
    getPropertyName,
    unwrapExpression,
} from "./utils.ts";

const TEST_FUNCTIONS = new Set(["describe", "it", "suite", "test"]);
const HOOK_FUNCTIONS = new Set([
    "afterAll",
    "afterEach",
    "beforeAll",
    "beforeEach",
]);
const FOCUS_OR_SKIP_MODIFIERS = new Set(["only", "skip", "todo"]);
const FOCUS_OR_SKIP_FUNCTIONS = new Set([
    "fdescribe",
    "fit",
    "xdescribe",
    "xit",
    "xtest",
]);
const TIMEOUT_OPTIONS = new Set(["retry", "timeout"]);
const DESCRIBE_OPTIONS = new Set(["timeout", "retries"]);
const SET_CONFIG_OPTIONS = new Set(["hookTimeout", "retry", "testTimeout"]);
const QUARANTINE_PATTERN = /^\s*quarantine:\s+#[1-9]\d*\s+\S/u;

const TIMEOUT_MESSAGE =
    "Remove the timeout or retry override. Await the event under test.";
const SKIP_MESSAGE =
    "Put // quarantine: #1234 <why> directly above the skipped or focused test.";

// Walks `it.effect.each(cases)` / `describe.skipIf(x)` / `it.layer(L)` down to the
// identifier that registers the test.
const chainRoot = (node: unknown): Option.Option<string> => {
    const expression = unwrapExpression(node);
    if (Option.isNone(expression)) return Option.none();
    const value = expression.value;
    if (value.type === "Identifier") return Option.some(value.name);
    if (value.type === "MemberExpression") return chainRoot(value.object);
    if (value.type === "CallExpression") return chainRoot(value.callee);
    return Option.none();
};

const isTestChain = (node: unknown) =>
    Option.exists(chainRoot(node), (name) => TEST_FUNCTIONS.has(name));

const hasEnabledOption = (node: unknown, names: ReadonlySet<string>) => {
    const expression = unwrapExpression(node);
    if (Option.isNone(expression) || expression.value.type !== "ObjectExpression")
        return false;
    return expression.value.properties.some(
        (property) =>
            property.type === "Property" &&
            Option.exists(getPropertyName(property.key), (name) =>
                names.has(name),
            ) &&
            Option.exists(
                unwrapExpression(property.value),
                (value) => value.type === "Literal" && value.value === true,
            ),
    );
};

const hasOption = (node: unknown, names: ReadonlySet<string>) => {
    const expression = unwrapExpression(node);
    if (Option.isNone(expression) || expression.value.type !== "ObjectExpression")
        return false;
    return expression.value.properties.some(
        (property) =>
            property.type === "Property" &&
            Option.exists(getPropertyName(property.key), (name) =>
                names.has(name),
            ),
    );
};

const isNumericLiteral = (node: unknown) =>
    Option.exists(
        unwrapExpression(node),
        (expression) =>
            expression.type === "Literal" && typeof expression.value === "number",
    );

const isStringLiteral = (node: unknown) =>
    Option.exists(
        unwrapExpression(node),
        (expression) =>
            expression.type === "Literal" && typeof expression.value === "string",
    );

const enclosingStatement = (node: ESTree.Node): ESTree.Node => {
    let current: ESTree.Node = node;
    while (current.parent && !/(?:Statement|Declaration)$/u.test(current.type)) {
        current = current.parent;
    }
    return current;
};

export default defineRule({
    meta: {
        type: "problem",
        docs: {
            description:
                "Disallow per-test timeouts and retries, and require a tracking issue for skipped or focused tests.",
        },
    },
    create(context) {
        if (!isTestFile(context.filename)) return {};

        const options = constantResolver(context.sourceCode);

        const reportUnlessQuarantined = (node: ESTree.Node) => {
            const statement = enclosingStatement(node);
            const comment = context.sourceCode
                .getCommentsBefore(statement)
                .at(-1);
            if (
                comment?.type === "Line" &&
                comment.loc.end.line + 1 === statement.loc.start.line &&
                QUARANTINE_PATTERN.test(comment.value) &&
                context.sourceCode.lines[comment.loc.start.line - 1]
                    ?.trimStart()
                    .startsWith("//")
            )
                return;
            context.report({ node, message: SKIP_MESSAGE });
        };

        return {
            CallExpression(node) {
                const callee = unwrapExpression(node.callee);
                if (Option.isNone(callee)) return;

                if (
                    callee.value.type === "MemberExpression" &&
                    Option.exists(
                        chainRoot(callee.value.object),
                        (name) => name === "vi",
                    ) &&
                    Option.exists(
                        getPropertyName(callee.value.property),
                        (name) => name === "setConfig",
                    )
                ) {
                    if (
                        hasOption(options(node.arguments[0]), SET_CONFIG_OPTIONS)
                    ) {
                        context.report({ node, message: TIMEOUT_MESSAGE });
                    }
                    return;
                }

                if (
                    callee.value.type === "Identifier" &&
                    HOOK_FUNCTIONS.has(callee.value.name)
                ) {
                    if (isNumericLiteral(node.arguments[1])) {
                        context.report({ node, message: TIMEOUT_MESSAGE });
                    }
                    return;
                }

                if (!isTestChain(callee.value)) return;
                if (callee.value.type === "MemberExpression") {
                    const { object, property } = callee.value;
                    const method = Option.getOrUndefined(
                        getPropertyName(property),
                    );
                    if (
                        object.type === "Identifier" &&
                        object.name === "test" &&
                        (method === "setTimeout" || method === "slow")
                    ) {
                        context.report({ node, message: TIMEOUT_MESSAGE });
                        return;
                    }
                    if (
                        method === "configure" &&
                        object.type === "MemberExpression" &&
                        Option.contains(
                            getPropertyName(object.property),
                            "describe",
                        ) &&
                        hasOption(options(node.arguments[0]), DESCRIBE_OPTIONS)
                    ) {
                        context.report({ node, message: TIMEOUT_MESSAGE });
                        return;
                    }
                }
                const second = options(node.arguments[1]);
                const third = options(node.arguments[2]);
                // `test(name, { timeout }, fn)` is the options-first spelling of the same override.
                if (
                    isNumericLiteral(third) ||
                    hasOption(third, TIMEOUT_OPTIONS) ||
                    hasOption(second, TIMEOUT_OPTIONS)
                ) {
                    context.report({ node, message: TIMEOUT_MESSAGE });
                }
                // `test(name, { skip: true }, fn)` is the options spelling of `test.skip`. A computed value
                // such as `{ skip: windowsHost }` is a platform gate, the same as `skipIf`, and stays allowed.
                if (
                    hasEnabledOption(second, FOCUS_OR_SKIP_MODIFIERS) ||
                    hasEnabledOption(third, FOCUS_OR_SKIP_MODIFIERS)
                ) {
                    reportUnlessQuarantined(node);
                }
            },
            Identifier(node) {
                if (!FOCUS_OR_SKIP_FUNCTIONS.has(node.name)) return;
                const parent = node.parent;
                if (parent?.type !== "CallExpression" || parent.callee !== node)
                    return;
                if (bindingDefinition(context.sourceCode, node)) {
                    const source = importSource(context.sourceCode, node);
                    if (source !== "vitest" && source !== "@effect/vitest")
                        return;
                }
                reportUnlessQuarantined(node);
            },
            MemberExpression(node) {
                if (
                    !Option.exists(getPropertyName(node.property), (n) =>
                        FOCUS_OR_SKIP_MODIFIERS.has(n),
                    )
                ) {
                    return;
                }
                // `it["skip"](...)` is the same registration; only a dynamic key is unknowable here.
                if (node.computed && !isStringLiteral(node.property)) return;
                if (!isTestChain(node.object)) return;
                reportUnlessQuarantined(node);
            },
        };
    },
});
