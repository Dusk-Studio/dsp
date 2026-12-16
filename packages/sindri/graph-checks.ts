import { dirname, relative } from "node:path";

import { Effect } from "effect";
import picomatch from "picomatch";

import type { Diagnostic } from "./config.ts";
import { dependencyGraph, type ImportEdge } from "./dependency-graph.ts";
import { assignLayer, SourceConfigError, type SourceFacts } from "./layers.ts";

const isTestFile = (file: string): boolean =>
    /(?:(?:^|\/)test\.(?:svelte\.)?[cm]?[jt]sx?$|\.(?:test|spec)\.[^.]+$|(?:^|\/)(?:test|tests|__tests__)\/)/.test(
        file,
    );

function exportTargets(value: unknown): string[] {
    if (typeof value === "string") return [value.replace(/^\.\//, "")];
    if (value !== null && typeof value === "object")
        return Object.values(value).flatMap(exportTargets);
    return [];
}
function isExported(file: string, exports: unknown): boolean {
    const map =
        exports !== null &&
        typeof exports === "object" &&
        !Array.isArray(exports) &&
        Object.keys(exports).some((key) => key.startsWith("."))
            ? Object.fromEntries(Object.entries(exports))
            : { ".": exports };
    for (const [key, value] of Object.entries(map))
        for (const target of exportTargets(value)) {
            const star = target.indexOf("*");
            let subpath = key;
            if (star < 0) {
                if (target !== file) continue;
            } else {
                const parts = target.split("*");
                const prefix = parts[0]!;
                const suffix = parts.at(-1)!;
                const length =
                    (file.length - parts.join("").length) / (parts.length - 1);
                if (
                    length < 0 ||
                    !Number.isInteger(length) ||
                    !file.startsWith(prefix) ||
                    !file.endsWith(suffix)
                )
                    continue;
                const capture = file.slice(prefix.length, prefix.length + length);
                if (parts.join(capture) !== file) continue;
                subpath = key.replaceAll("*", capture);
            }
            const winner = Object.keys(map)
                .filter((candidate) => {
                    const star = candidate.indexOf("*");
                    return star < 0
                        ? candidate === subpath
                        : subpath.startsWith(candidate.slice(0, star)) &&
                              subpath.endsWith(candidate.slice(star + 1)) &&
                              subpath.length >= candidate.length - 1 &&
                              candidate.indexOf("*", star + 1) < 0;
                })
                .sort((a, b) => {
                    if (a === subpath) return -1;
                    if (b === subpath) return 1;
                    return (
                        b.split("*")[0]!.length - a.split("*")[0]!.length ||
                        b.length - a.length
                    );
                })[0];
            if (winner === key && value !== null) return true;
        }
    return false;
}

export const checkGraph = Effect.fnUntraced(function* (
    root: string,
    config: SourceFacts,
    files: string[],
) {
    const { edges, packageOf } = yield* dependencyGraph(root, files);
    return yield* Effect.try({
        try: () => {
            const diagnostics: Diagnostic[] = [];
            const add = (
                edge: ImportEdge,
                rule: string,
                message: string,
                importChain?: string[],
            ) =>
                diagnostics.push({
                    tool: "sindri",
                    rule,
                    file: edge.from,
                    line: edge.line,
                    message,
                    ...(importChain === undefined ? {} : { importChain }),
                });
            const layers = config.layers ?? [];
            const layerByFile = new Map(
                files.map((file) => [file, assignLayer(file, layers)]),
            );
            const layerIndexes = new Map(
                layers.map((layer, index) => [layer.name, index]),
            );
            const inRoot = picomatch(
                (config.roots ?? []).map((root) => root + "/**"),
                { dot: true },
            );
            const ownerMatches = picomatch(config.owners ?? [], { dot: true });
            const ownerByFile = new Map<string, string | undefined>();
            const ownerOf = (file: string) => {
                if (ownerByFile.has(file)) return ownerByFile.get(file);
                const found: string[] = [];
                for (let dir = dirname(file); dir !== "."; dir = dirname(dir))
                    if (ownerMatches(dir)) found.push(dir);
                if (found.length > 1)
                    throw new SourceConfigError({
                        message: `Ambiguous source.owners: ${file} matches ${found.join(", ")}`,
                        path: "source.owners",
                    });
                const owner =
                    found[0] ?? (inRoot(file) ? dirname(file) : undefined);
                ownerByFile.set(file, owner);
                return owner;
            };
            for (const file of files) ownerOf(file);
            const ownerEdges = new Map<string, Map<string, ImportEdge[]>>();
            const generated = picomatch(config.generated ?? [], { dot: true });
            const restricted = (config.restricted ?? []).map(
                ({ module, allow }) => ({
                    matches: picomatch(module, { dot: true }),
                    allowed: picomatch(allow, { dot: true }),
                }),
            );

            for (const edge of edges) {
                const { from, to, module } = edge;
                for (const { matches, allowed } of restricted)
                    if (
                        !allowed(from) &&
                        (matches(module) || (to !== undefined && matches(to)))
                    )
                        add(
                            edge,
                            "restricted-module",
                            `${module} is restricted`,
                            [from, to ?? module],
                        );
                if (to === undefined || generated(to)) continue;

                const own = packageOf(from);
                const target = packageOf(to);
                const isTest = isTestFile(from);
                const fromLayer = layerIndexes.get(
                    layerByFile.get(from) ?? "unassigned",
                );
                const toLayer = layerIndexes.get(
                    layerByFile.get(to) ?? assignLayer(to, layers),
                );
                if (
                    !(isTest && own === target) &&
                    fromLayer !== undefined &&
                    toLayer !== undefined &&
                    toLayer < fromLayer &&
                    !layers[fromLayer]?.mayImport?.includes(layers[toLayer]!.name)
                ) {
                    add(
                        edge,
                        "layer-direction",
                        `${layers[fromLayer]!.name} may not import ${layers[toLayer]!.name}`,
                        [from, to],
                    );
                }
                if (config.exports && own !== target && target !== undefined) {
                    const local = relative(target.dir, to);
                    if (!isExported(local, target.exports))
                        add(
                            edge,
                            "exports",
                            `Import of ${to} bypasses ${target.name ?? target.dir} exports`,
                            [from, to],
                        );
                }
                if (
                    isTest ||
                    to.startsWith("../") ||
                    to.split("/").includes("node_modules")
                )
                    continue;
                const origin = ownerOf(from);
                const destination = ownerOf(to);
                if (
                    origin === undefined ||
                    destination === undefined ||
                    origin === destination
                )
                    continue;
                const targets =
                    ownerEdges.get(origin) ?? new Map<string, ImportEdge[]>();
                const imports = targets.get(destination) ?? [];
                imports.push(edge);
                targets.set(destination, imports);
                ownerEdges.set(origin, targets);
            }

            // Strongly connected groups of owners: every import between two
            // members of a group is part of some cycle.
            const index = new Map<string, number>();
            const low = new Map<string, number>();
            const stack: string[] = [];
            const onStack = new Set<string>();
            const components: string[][] = [];
            function connect(owner: string) {
                index.set(owner, index.size);
                low.set(owner, index.get(owner)!);
                stack.push(owner);
                onStack.add(owner);
                for (const target of ownerEdges.get(owner)?.keys() ?? []) {
                    if (!index.has(target)) {
                        connect(target);
                        low.set(
                            owner,
                            Math.min(low.get(owner)!, low.get(target)!),
                        );
                    } else if (onStack.has(target))
                        low.set(
                            owner,
                            Math.min(low.get(owner)!, index.get(target)!),
                        );
                }
                if (low.get(owner) !== index.get(owner)) return;
                const component: string[] = [];
                let member: string;
                do {
                    member = stack.pop()!;
                    onStack.delete(member);
                    component.push(member);
                } while (member !== owner);
                if (component.length > 1) components.push(component.sort());
            }
            for (const owner of ownerEdges.keys())
                if (!index.has(owner)) connect(owner);

            for (const component of components) {
                const members = new Set(component);
                for (const origin of component)
                    for (const [target, found] of ownerEdges.get(origin) ?? [])
                        if (members.has(target))
                            for (const edge of found) {
                                if (edge.to === undefined) continue;
                                add(
                                    edge,
                                    "owner-cycle",
                                    `Owner cycle among ${component.join(", ")}: ${origin} imports ${target}`,
                                    [edge.from, edge.to],
                                );
                            }
            }
            return diagnostics;
        },
        catch: (cause) =>
            cause instanceof SourceConfigError
                ? cause
                : new Error(
                      cause instanceof Error ? cause.message : String(cause),
                      { cause },
                  ),
    });
});
