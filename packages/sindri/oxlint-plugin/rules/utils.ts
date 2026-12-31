import type { ESTree, SourceCode } from "@oxlint/plugins";
import * as Option from "effect/Option";

type ExpressionWrapper =
    | ESTree.ChainExpression
    | ESTree.ParenthesizedExpression
    | ESTree.TSNonNullExpression
    | ESTree.TSSatisfiesExpression
    | ESTree.TSAsExpression
    | ESTree.TSTypeAssertion;

type AstNode = ESTree.Node;

const asAstNode = (node: unknown): Option.Option<AstNode> =>
    typeof node === "object" &&
    node !== null &&
    "type" in node &&
    typeof node.type === "string"
        ? Option.some(node as AstNode)
        : Option.none();

const isExpressionWrapper = (node: AstNode): node is ExpressionWrapper =>
    node.type === "ChainExpression" ||
    node.type === "ParenthesizedExpression" ||
    node.type === "TSNonNullExpression" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "TSAsExpression" ||
    node.type === "TSTypeAssertion";

export function unwrapExpression(node: unknown): Option.Option<AstNode> {
    let current = asAstNode(node);

    while (Option.isSome(current) && isExpressionWrapper(current.value)) {
        current = asAstNode(current.value.expression);
    }

    return current;
}

export function getPropertyName(node: unknown): Option.Option<string> {
    return Option.flatMap(asAstNode(node), (expression) => {
        if (
            expression.type === "Identifier" &&
            typeof expression.name === "string"
        ) {
            return Option.some(expression.name);
        }
        if (
            expression.type === "PrivateIdentifier" &&
            typeof expression.name === "string"
        ) {
            return Option.some(expression.name);
        }
        if (
            expression.type === "Literal" &&
            typeof expression.value === "string"
        ) {
            return Option.some(expression.value);
        }
        return Option.none();
    });
}

export function isIdentifier(
    node: Option.Option<AstNode>,
    name?: string,
): boolean {
    if (Option.isNone(node)) return false;
    const expression = node.value;
    return (
        expression.type === "Identifier" &&
        typeof expression.name === "string" &&
        (name === undefined || expression.name === name)
    );
}

type Identifier = Extract<ESTree.Node, { type: "Identifier" }>;

export function bindingDefinition(sourceCode: SourceCode, id: Identifier) {
    let scope = sourceCode.getScope(id);
    while (true) {
        const binding = scope.set.get(id.name);
        if (binding) return binding.defs[0];
        if (!scope.upper) return;
        scope = scope.upper;
    }
}

export function importSource(sourceCode: SourceCode, id: Identifier) {
    const def = bindingDefinition(sourceCode, id);
    if (def?.type === "ImportBinding" && def.parent?.type === "ImportDeclaration")
        return def.parent.source.value;
}

export function constantResolver(sourceCode: SourceCode) {
    const initializer = (id: Identifier) => {
        const def = bindingDefinition(sourceCode, id);
        if (
            def?.type === "Variable" &&
            def.parent?.type === "VariableDeclaration" &&
            def.parent.kind === "const" &&
            def.node.type === "VariableDeclarator" &&
            def.node.id.type === "Identifier"
        )
            return def.node.init;
    };
    return (argument: unknown) => {
        let expression = unwrapExpression(argument);
        const seen = new Set<Identifier>();
        while (
            Option.isSome(expression) &&
            expression.value.type === "Identifier"
        ) {
            if (seen.has(expression.value)) return;
            seen.add(expression.value);
            expression = unwrapExpression(initializer(expression.value));
        }
        return Option.getOrUndefined(expression);
    };
}
