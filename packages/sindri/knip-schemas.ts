import {
    API,
    SymbolFlags,
    type Project,
} from "@typescript/native/unstable/async";
import type { Issue, ReporterOptions } from "knip";

const marker = "~effect/Schema/Schema";
const categories = ["exports", "nsExports", "duplicates"] as const;
const names = (issue: Issue) =>
    issue.symbols?.map(({ symbol }) => symbol) ?? [issue.symbol];

async function schemaExports(
    project: Project,
    file: string,
    candidates: Set<string>,
) {
    const schemas = new Set<string>();
    const source = await project.program.getSourceFile(file);
    const { checker } = project;
    const module = source && (await checker.getSymbolAtLocation(source));
    if (!module) return schemas;
    for (const symbol of await checker.getExportsOfModule(module)) {
        if (!candidates.has(symbol.name)) continue;
        const target =
            symbol.flags & SymbolFlags.Alias
                ? await checker.getAliasedSymbol(symbol)
                : symbol;
        if (!(target.flags & SymbolFlags.Value)) continue;
        const type = await checker.getTypeOfSymbol(target);
        const property = type && (await checker.getPropertyOfType(type, marker));
        const id = property && (await checker.getTypeOfSymbol(property));
        if (id?.isStringLiteralType() && id.value === marker)
            schemas.add(symbol.name);
    }
    return schemas;
}

export default async function preserveSchemas(options: ReporterOptions) {
    const { cwd, counters, issues } = options;
    const candidates = new Map<string, { path: string; symbols: Set<string> }>();
    for (const category of categories) {
        for (const [file, findings] of Object.entries(issues[category])) {
            for (const issue of Object.values(findings)) {
                const candidate = candidates.get(file) ?? {
                    path: issue.filePath,
                    symbols: new Set<string>(),
                };
                for (const name of names(issue)) candidate.symbols.add(name);
                candidates.set(file, candidate);
            }
        }
    }
    if (!candidates.size) return options;
    const api = new API({ cwd });
    try {
        const snapshot = await api.updateSnapshot({
            openFiles: [...candidates.values()].map(({ path }) => path),
        });
        for (const [file, { path, symbols }] of candidates) {
            const project = await snapshot.getDefaultProjectForFile(path);
            if (!project) continue;
            const schemas = await schemaExports(project, path, symbols);
            for (const category of categories) {
                const findings = issues[category][file];
                if (!findings) continue;
                for (const [key, issue] of Object.entries(findings)) {
                    const group = names(issue);
                    if (
                        group.length &&
                        group.every((name) => schemas.has(name))
                    ) {
                        delete findings[key];
                        counters[category]--;
                    }
                }
                if (!Object.keys(findings).length) delete issues[category][file];
            }
        }
        return options;
    } finally {
        await api.close();
    }
}
