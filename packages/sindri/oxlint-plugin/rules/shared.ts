import { relative } from "node:path";

import type { ESTree } from "@oxlint/plugins";
import picomatch from "picomatch";

export const isTestFile = (filename: string) =>
    /(?:(?:^|\/)test\.(?:svelte\.)?[cm]?[jt]sx?$|\.(?:test|spec)\.(?:svelte\.)?[cm]?[jt]sx?$|(?:^|\/)(?:test|tests|__tests__)\/)/u.test(
        filename.replaceAll("\\", "/"),
    );
export const isBrowserTestFile = (filename: string) =>
    /\.browser\.(?:test|spec)\.(?:svelte\.)?[cm]?[jt]sx?$/u.test(filename);
export const matches = (filename: string, patterns: readonly string[]) => {
    const path = relative(process.cwd(), filename).replaceAll("\\", "/");
    return patterns.some((pattern) => picomatch(pattern)(path));
};
export const stringArray = (value: unknown): string[] =>
    Array.isArray(value)
        ? value.filter((item): item is string => typeof item === "string")
        : [];
export const option = (options: readonly unknown[], key: string): unknown => {
    const first = options[0];
    return typeof first === "object" && first !== null && key in first
        ? Reflect.get(first, key)
        : undefined;
};
export const runner = (node: ESTree.Node): string | undefined => {
    if (node.type !== "MemberExpression" || node.object.type !== "Identifier")
        return;
    const property =
        node.property.type === "Identifier" && !node.computed
            ? node.property.name
            : node.property.type === "Literal" &&
                typeof node.property.value === "string"
              ? node.property.value
              : undefined;
    if (node.object.name === "Effect" && property?.startsWith("run"))
        return `Effect.${property}`;
    if (node.object.name === "ManagedRuntime" && property === "make")
        return "ManagedRuntime.make";
};
