import { defineRule } from "@oxlint/plugins";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";

import { getPropertyName, isIdentifier, unwrapExpression } from "./utils.ts";

const COMPILER_METHODS = new Set<string>([
    "is",
    "asserts",
    "decodeEffect",
    "decodeExit",
    "decodeOption",
    "decodePromise",
    "decodeResult",
    "decodeSync",
    "decodeUnknownExit",
    "decodeUnknownEffect",
    "decodeUnknownOption",
    "decodeUnknownPromise",
    "decodeUnknownResult",
    "decodeUnknownSync",

    "encodeExit",
    "encodeEffect",
    "encodeOption",
    "encodePromise",
    "encodeResult",
    "encodeSync",
    "encodeUnknownExit",
    "encodeUnknownEffect",
    "encodeUnknownOption",
    "encodeUnknownPromise",
    "encodeUnknownResult",
    "encodeUnknownSync",
] satisfies (keyof typeof Schema)[]);

const getSchemaCompilerMethod = (callee: unknown): Option.Option<string> => {
    const expression = unwrapExpression(callee);
    if (
        Option.isNone(expression) ||
        expression.value.type !== "MemberExpression"
    ) {
        return Option.none();
    }

    const object = unwrapExpression(expression.value.object);
    if (!isIdentifier(object, "Schema")) return Option.none();

    return Option.filter(getPropertyName(expression.value.property), (method) =>
        COMPILER_METHODS.has(method),
    );
};

const isStaticSchemaReference = (node: unknown): boolean => {
    const expression = unwrapExpression(node);
    if (Option.isNone(expression)) return false;

    if (expression.value.type === "Identifier") {
        const [firstChar] = expression.value.name;
        return firstChar !== undefined && firstChar.toUpperCase() === firstChar;
    }

    return (
        expression.value.type === "MemberExpression" &&
        !expression.value.computed &&
        isStaticSchemaReference(expression.value.object)
    );
};

const isNestedStaticSchemaCall = (node: unknown): boolean => {
    const expression = unwrapExpression(node);
    if (Option.isNone(expression) || expression.value.type !== "CallExpression")
        return false;

    const callee = unwrapExpression(expression.value.callee);
    if (Option.isNone(callee) || callee.value.type !== "MemberExpression")
        return false;

    const object = unwrapExpression(callee.value.object);
    if (!isIdentifier(object, "Schema")) return false;

    const method = getPropertyName(callee.value.property);
    if (Option.isSome(method) && method.value === "fromJsonString") {
        const firstArg = expression.value.arguments[0];
        return (
            isStaticSchemaReference(firstArg) ||
            isNestedStaticSchemaCall(firstArg)
        );
    }

    return true;
};

const isImmediatelyInvoked = (node: unknown): boolean => {
    const expression = unwrapExpression(node);
    if (Option.isNone(expression)) return false;

    const parent =
        "parent" in expression.value
            ? unwrapExpression(expression.value.parent)
            : Option.none();
    return (
        Option.isSome(parent) &&
        parent.value.type === "CallExpression" &&
        unwrapExpression(parent.value.callee).pipe(
            Option.exists((callee) => callee === expression.value),
        )
    );
};

export default defineRule({
    meta: {
        type: "problem",
        docs: {
            description:
                "Disallow Schema decoder/encoder compiler calls inside function bodies; hoist them to module scope.",
        },
    },
    create(context) {
        let functionDepth = 0;

        const enterFunction = () => {
            functionDepth++;
        };

        const exitFunction = () => {
            functionDepth--;
        };

        return {
            FunctionDeclaration: enterFunction,
            "FunctionDeclaration:exit": exitFunction,
            FunctionExpression: enterFunction,
            "FunctionExpression:exit": exitFunction,
            ArrowFunctionExpression: enterFunction,
            "ArrowFunctionExpression:exit": exitFunction,
            CallExpression(node) {
                if (functionDepth === 0) return;

                const method = getSchemaCompilerMethod(node.callee);
                if (Option.isNone(method)) return;
                if (!isImmediatelyInvoked(node)) return;

                const firstArg = node.arguments[0];
                const high = firstArg && isNestedStaticSchemaCall(firstArg);
                if (!high && !isStaticSchemaReference(firstArg)) return;

                context.report({
                    node: node.callee,
                    message: `Hoist Schema.${method.value}(...) to module scope. Each call rebuilds ${high ? "the schema and its compiler" : "the compiled function"}.`,
                });
            },
        };
    },
});
