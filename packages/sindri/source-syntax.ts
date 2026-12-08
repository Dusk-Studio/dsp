import { createRequire } from "node:module";

import { parseSync, Visitor, type Node } from "oxc-parser";
import type { AST } from "svelte/compiler";

export type ModuleRequest = {
    name: string;
    start: number;
    kind: "import" | "type-only" | "dynamic-import" | "require";
};

export function moduleRequests(filename: string, text: string): ModuleRequest[] {
    const requests: ModuleRequest[] = [];
    const add = (node: Node | null | undefined, kind: ModuleRequest["kind"]) => {
        const name =
            node?.type === "Literal"
                ? node.value
                : node?.type === "TemplateLiteral" &&
                    node.expressions.length === 0
                  ? node.quasis[0]?.value.cooked
                  : undefined;
        if (node && typeof name === "string") {
            requests.push({
                name,
                start: node.start,
                kind,
            });
        }
    };
    new Visitor({
        ImportDeclaration(node) {
            const typeOnly =
                node.importKind === "type" ||
                (node.specifiers.length > 0 &&
                    node.specifiers.every(
                        (specifier) =>
                            specifier.type === "ImportSpecifier" &&
                            specifier.importKind === "type",
                    ));
            add(node.source, typeOnly ? "type-only" : "import");
        },
        ExportNamedDeclaration(node) {
            const typeOnly =
                node.exportKind === "type" ||
                (node.specifiers.length > 0 &&
                    node.specifiers.every(
                        (specifier) => specifier.exportKind === "type",
                    ));
            add(node.source, typeOnly ? "type-only" : "import");
        },
        ExportAllDeclaration(node) {
            add(node.source, node.exportKind === "type" ? "type-only" : "import");
        },
        ImportExpression(node) {
            add(node.source, "dynamic-import");
        },
        TSImportType(node) {
            add(node.source, "type-only");
        },
        TSImportEqualsDeclaration(node) {
            if (node.moduleReference.type === "TSExternalModuleReference") {
                add(
                    node.moduleReference.expression,
                    node.importKind === "type" ? "type-only" : "require",
                );
            }
        },
        CallExpression(node) {
            if (
                node.callee.type === "Identifier" &&
                node.callee.name === "require"
            ) {
                add(node.arguments[0], "require");
            }
        },
    }).visit(parseSync(filename, text).program);
    return requests;
}

function parseSvelte(filename: string, source: string) {
    const compiler: typeof import("svelte/compiler") =
        createRequire(filename)("svelte/compiler");
    return compiler.parse(source, { modern: true });
}

export function svelteScripts(filename: string, source: string): string {
    return scriptText(filename, source, parseSvelte(filename, source));
}

function scriptText(filename: string, source: string, ast: AST.Root): string {
    const ranges = [ast.module, ast.instance]
        .flatMap((block) => {
            if (!block) return [];
            const { content } = block;
            if (
                !("start" in content) ||
                typeof content.start !== "number" ||
                !("end" in content) ||
                typeof content.end !== "number"
            ) {
                throw new Error(`Missing Svelte script range in ${filename}`);
            }
            return [{ start: content.start, end: content.end }];
        })
        .sort((a, b) => a.start - b.start);
    let cursor = 0;
    let scripts = "";
    for (const { start, end } of ranges) {
        scripts += source.slice(cursor, start).replace(/[^\n]/g, " ");
        scripts += source.slice(start, end);
        cursor = end;
    }
    return scripts;
}
