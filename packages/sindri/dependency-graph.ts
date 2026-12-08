import { isBuiltin } from "node:module";
import { basename, dirname, join, relative } from "node:path";

import { Effect, FileSystem, Schema } from "effect";
import { parseTsconfig } from "get-tsconfig";
import { ResolverFactory } from "oxc-resolver";

import { moduleRequests, svelteScripts } from "./source-syntax.ts";

const dependencies = Schema.Record(Schema.String, Schema.String);
const readPackage = Schema.decodeUnknownEffect(
    Schema.fromJsonString(
        Schema.Struct({
            name: Schema.optionalKey(Schema.String),
            exports: Schema.optionalKey(Schema.Unknown),
            dependencies: Schema.optionalKey(dependencies),
            devDependencies: Schema.optionalKey(dependencies),
            peerDependencies: Schema.optionalKey(dependencies),
        }),
    ),
);

export interface ImportEdge {
    from: string;
    module: string;
    to?: string;
    line: number;
}

const scriptExtensions = /\.(?:[cm]?[jt]sx?|svelte|astro)$/;
const markupExtensions = /\.(?:svelte|astro)$/;
const blank = (text: string) => text.replace(/[^\n]/g, " ");

function astroScripts(source: string) {
    const frontmatter = /^(---[^\S\n]*\r?\n)([\s\S]*?)(^---[^\S\n]*\r?$)/m.exec(
        source,
    );
    let cursor = 0;
    let scripts = "";
    if (frontmatter?.index === 0) {
        scripts =
            blank(frontmatter[1]!) + frontmatter[2] + blank(frontmatter[3]!);
        cursor = frontmatter[0].length;
    }
    const script = /(<script\b[^>]*>)([\s\S]*?)(<\/script\s*>)/gi;
    script.lastIndex = cursor;
    for (const match of source.matchAll(script)) {
        scripts +=
            blank(source.slice(cursor, match.index) + match[1]) +
            match[2] +
            blank(match[3]!);
        cursor = match.index + match[0].length;
    }
    return scripts;
}

function resolvers(config: string | undefined) {
    // Oxc can silently fall back when a config cannot be read.
    if (config !== undefined) parseTsconfig(config);
    const options = {
        extensions: [".ts", ".tsx", ".js", ".jsx", ".json", ".svelte", ".astro"],
        extensionAlias: {
            ".js": [".js", ".ts", ".tsx"],
            ".mjs": [".mjs", ".mts"],
            ".cjs": [".cjs", ".cts"],
        },
        ...(config === undefined
            ? {}
            : {
                  tsconfig: { configFile: config, references: "auto" as const },
              }),
    };
    const esm = new ResolverFactory({
        ...options,
        conditionNames: ["svelte", "import", "node", "default"],
    });
    const cjs = esm.cloneWithOptions({
        ...options,
        conditionNames: ["svelte", "require", "node", "default"],
    });
    const types = esm.cloneWithOptions({
        ...options,
        conditionNames: ["types", "svelte", "import", "node", "default"],
    });
    return { esm, cjs, types };
}

function nearest<T>(scopes: ReadonlyMap<string, T>, file: string): T | undefined {
    for (let dir = dirname(file); ; dir = dirname(dir)) {
        const scope = scopes.get(dir);
        if (scope !== undefined || dir === ".") return scope;
    }
}

export const dependencyGraph = Effect.fnUntraced(function* (
    root: string,
    files: string[],
) {
    const fs = yield* FileSystem.FileSystem;
    const manifests = new Map(
        yield* Effect.forEach(
            files.filter((file) => basename(file) === "package.json"),
            Effect.fnUntraced(function* (file) {
                const dir = dirname(file);
                const manifest = yield* readPackage(
                    yield* fs.readFileString(join(root, file)),
                ).pipe(
                    Effect.mapError(
                        (cause) =>
                            new Error(`Cannot read ${file}: ${cause.message}`, {
                                cause,
                            }),
                    ),
                );
                return [dir, { dir, ...manifest }] as const;
            }),
            { concurrency: 16 },
        ),
    );
    const configs = new Map(
        files
            .filter((file) => basename(file) === "tsconfig.json")
            .map((file) => [dirname(file), join(root, file)]),
    );
    const cache = new Map<string | undefined, ReturnType<typeof resolvers>>();
    const edges = yield* Effect.forEach(
        files.filter((file) => scriptExtensions.test(file)),
        Effect.fnUntraced(function* (file) {
            const filename = join(root, file);
            const source = yield* fs.readFileString(filename);
            return yield* Effect.try({
                try: () => {
                    const config = nearest(configs, file);
                    let resolver = cache.get(config);
                    if (resolver === undefined) {
                        resolver = resolvers(config);
                        cache.set(config, resolver);
                    }
                    const { cjs, esm, types } = resolver;
                    const text = file.endsWith(".svelte")
                        ? svelteScripts(filename, source)
                        : file.endsWith(".astro")
                          ? astroScripts(source)
                          : source;
                    const parseName = markupExtensions.test(file)
                        ? filename + ".ts"
                        : filename;
                    const manifest = nearest(manifests, file);
                    const kit =
                        manifest &&
                        (manifest.dependencies?.["@sveltejs/kit"] ??
                            manifest.devDependencies?.["@sveltejs/kit"] ??
                            manifest.peerDependencies?.["@sveltejs/kit"]);
                    return moduleRequests(parseName, text).map(
                        (request): ImportEdge => {
                            const module = request.name;
                            const line = text
                                .slice(0, request.start)
                                .split("\n").length;
                            const edge = { from: file, module, line };
                            // SvelteKit's virtual imports have no physical target, but their names
                            // can still be restricted. Oxc reads aliases from the product tsconfig.
                            if (
                                isBuiltin(module) ||
                                (kit &&
                                    /^\$(?:app|env)\/|^\$service-worker$/.test(
                                        module,
                                    ))
                            )
                                return edge;
                            const resolver =
                                request.kind === "require" ? cjs : esm;
                            const target =
                                resolver.resolveFileSync(filename, module).path ??
                                types.resolveDtsSync(filename, module).path ??
                                (kit &&
                                manifest &&
                                (module === "$lib" || module.startsWith("$lib/"))
                                    ? resolver.resolveFileSync(
                                          filename,
                                          join(
                                              root,
                                              manifest.dir,
                                              "src/lib",
                                              module.slice(5),
                                          ),
                                      ).path
                                    : undefined);
                            return target === undefined
                                ? edge
                                : { ...edge, to: relative(root, target) };
                        },
                    );
                },
                catch: (cause) =>
                    new Error(
                        `Cannot analyze ${file}: ${cause instanceof Error ? cause.message : String(cause)}`,
                        { cause },
                    ),
            });
        }),
        { concurrency: 16 },
    );
    return {
        edges: edges.flat(),
        packageOf: (file: string) =>
            file.startsWith("../") || file.split("/").includes("node_modules")
                ? undefined
                : nearest(manifests, file),
    };
});
