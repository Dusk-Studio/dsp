import { execFileSync } from "node:child_process";
import { existsSync, globSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

type Workspace = { name: string; path: string };
type PackageManager = "bun" | "pnpm";
type PackageManifest = {
    name?: unknown;
    workspaces?: unknown;
    scripts?: Record<string, unknown>;
    dependencies?: unknown;
    devDependencies?: unknown;
    peerDependencies?: unknown;
    optionalDependencies?: unknown;
};

export type ChangedPlan =
    | { full: true }
    | {
          full: false;
          base: string;
          files: string[];
          packages: Workspace[];
          root: boolean;
          vitest: string[];
      };

type Policy = {
    fullWorkspace?: (file: string) => boolean;
    ignore?: (file: string) => boolean;
    fullPackage?: (file: string) => boolean;
};

function output(command: string, ...args: string[]) {
    return execFileSync(command, args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 16 * 1024 * 1024,
    });
}

function comparison() {
    const { GITHUB_EVENT_NAME: event, GITHUB_EVENT_PATH: path } = process.env;

    if (!event) return output("git", "merge-base", "origin/main", "HEAD").trim();
    // SQL consumers need the full suite on pushes, even with a known before SHA.
    if (event !== "pull_request" || !path) return;
    const payload: { pull_request?: { base?: { sha?: string } } } = JSON.parse(
        readFileSync(path, "utf8"),
    );
    const base = payload.pull_request?.base?.sha;
    if (typeof base !== "string" || !/^[a-f0-9]{40}$/.test(base)) return;
    output("git", "merge-base", "--is-ancestor", base, "HEAD");
    return base;
}

function workspaceInput(file: string) {
    return (
        /^(?:apps|packages|scripts|tests|tooling|patches|\.github\/(?:actions|workflows)|\.githooks)\//.test(
            file,
        ) ||
        /^(?:package\.json|pnpm-(?:lock|workspace)\.yaml|bun\.lock|\.npmrc|\.gitmodules|\.pnpmfile\.cjs|turbo\.jsonc?|tsconfig(?:\.[^/]+)?\.json|knip\.jsonc?|\.ox(?:lint|fmt)rc\.json|bunfig\.toml)$/.test(
            file,
        ) ||
        /^(?:[^/]+\.config|playwright(?:\.[^/]+)?)\.[cm]?[jt]s$/.test(file)
    );
}

function sharedInput(file: string) {
    return (
        !existsSync(file) ||
        /\/(?:test-support|testkit|__fixtures__|fixtures)\//.test(file) ||
        (/\/(?:tests?|__tests__)\//.test(file) &&
            !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)) ||
        /(?:^|[./-])(?:runtime|composition|harness|testing|setup|config|tsconfig|vitest|vite|turbo|pnpm-lock|bun\.lock)(?:[./-]|$)/.test(
            file,
        )
    );
}

function detectPackageManager(cwd = process.cwd()): PackageManager {
    if (
        existsSync(join(cwd, "pnpm-workspace.yaml")) ||
        existsSync(join(cwd, "pnpm-lock.yaml"))
    )
        return "pnpm";
    if (existsSync(join(cwd, "bun.lock"))) return "bun";
    try {
        const pkg: { packageManager?: unknown } = JSON.parse(
            readFileSync(join(cwd, "package.json"), "utf8"),
        );
        if (
            typeof pkg.packageManager === "string" &&
            pkg.packageManager.startsWith("bun@")
        )
            return "bun";
    } catch {
        // Fall back to pnpm when package.json is missing or unreadable.
    }
    return "pnpm";
}

function workspacePatterns(workspaces: unknown): string[] {
    const list = Array.isArray(workspaces)
        ? workspaces
        : typeof workspaces === "object" &&
            workspaces !== null &&
            "packages" in workspaces &&
            Array.isArray(workspaces.packages)
          ? workspaces.packages
          : null;
    if (!list) return [];
    return list.filter((entry): entry is string => typeof entry === "string");
}

function dependencyNames(pkg: PackageManifest): string[] {
    const names: string[] = [];
    for (const field of [
        pkg.dependencies,
        pkg.devDependencies,
        pkg.peerDependencies,
        pkg.optionalDependencies,
    ]) {
        if (typeof field === "object" && field !== null)
            names.push(...Object.keys(field));
    }
    return names;
}

function resolveBunWorkspaces(
    roots: Set<string>,
    cwd = process.cwd(),
): Workspace[] {
    const rootPkg: PackageManifest = JSON.parse(
        readFileSync(join(cwd, "package.json"), "utf8"),
    );
    const dirs = new Set<string>();
    for (const raw of workspacePatterns(rootPkg.workspaces)) {
        const negated = raw.startsWith("!");
        const pattern = (negated ? raw.slice(1) : raw)
            .replace(/^\.\//, "")
            .replace(/\/+$/, "");
        if (!pattern) continue;
        for (const match of globSync(pattern, { cwd })) {
            const normalized = match
                .replace(/\\/g, "/")
                .replace(/^\.\//, "")
                .replace(/\/+$/, "");
            if (
                !normalized ||
                normalized === "." ||
                /(?:^|\/)(?:node_modules|\.git)(?:\/|$)/.test(normalized)
            )
                continue;
            if (negated) dirs.delete(normalized);
            else dirs.add(normalized);
        }
    }

    const byPath = new Map<string, Workspace>();
    const dependents = new Map<string, Set<string>>();
    const addDependent = (dep: string, consumerPath: string) => {
        let consumers = dependents.get(dep);
        if (!consumers) {
            consumers = new Set<string>();
            dependents.set(dep, consumers);
        }
        consumers.add(consumerPath);
    };

    const rootName = typeof rootPkg.name === "string" ? rootPkg.name : "";
    byPath.set("", { name: rootName, path: "" });
    for (const dep of dependencyNames(rootPkg)) addDependent(dep, "");

    for (const dir of dirs) {
        const manifestPath = join(cwd, dir, "package.json");
        if (!existsSync(manifestPath)) continue;
        const pkg: PackageManifest = JSON.parse(
            readFileSync(manifestPath, "utf8"),
        );
        if (typeof pkg.name !== "string" || !pkg.name)
            throw new Error(`Missing package name in ${dir}/package.json`);
        byPath.set(dir, { name: pkg.name, path: dir });
        for (const dep of dependencyNames(pkg)) addDependent(dep, dir);
    }

    const visited = new Set<string>();
    const queue: string[] = [];
    for (const root of roots) {
        if (byPath.has(root) && !visited.has(root)) {
            visited.add(root);
            queue.push(root);
        }
    }
    for (let i = 0; i < queue.length; i++) {
        const currentPath = queue[i]!;
        if (!currentPath) continue;
        const current = byPath.get(currentPath);
        if (!current) continue;
        for (const consumer of dependents.get(current.name) ?? []) {
            if (!visited.has(consumer)) {
                visited.add(consumer);
                queue.push(consumer);
            }
        }
    }
    return [...visited].map((path) => byPath.get(path)!);
}

// Keep the planner dependency-free so CI can import the source before install.
export function changedPlan(policy: Policy = {}): ChangedPlan {
    const full = { full: true } satisfies ChangedPlan;
    let base;
    let paths;
    try {
        base = comparison();
        if (!base) return full;
        paths = [
            ...output(
                "git",
                "diff",
                "--ignore-submodules=none",
                "--name-only",
                "--no-renames",
                "-z",
                base,
                "--",
            ).split("\0"),
            ...output(
                "git",
                "ls-files",
                "-z",
                "--others",
                "--exclude-standard",
            ).split("\0"),
        ];
    } catch {
        console.warn("Cannot compare Git revisions. Running all checks.");
        return full;
    }
    const files: string[] = [];
    const roots = new Set<string>();
    for (const file of paths) {
        if (
            !file ||
            /^docs\/|\.(?:md|mdx|markdown)$/i.test(file) ||
            policy.ignore?.(file)
        )
            continue;
        if (policy.fullWorkspace?.(file)) return full;
        if (!workspaceInput(file)) continue;
        if (process.env.CI_TREE_PROOF === "rejected") return full;
        files.push(file);
        const root = /^(?:apps|packages)\/[\w-]+(?=\/)/.exec(file)?.[0];
        if (
            !root ||
            root === "packages/dusk-shared" ||
            file.endsWith("/package.json") ||
            !existsSync(root + "/package.json")
        )
            return full;
        roots.add(root);
    }

    let workspaces: Workspace[] = [];
    if (roots.size) {
        try {
            if (detectPackageManager() === "bun") {
                workspaces = resolveBunWorkspaces(roots);
            } else {
                // pnpm stops at the workspace root instead of expanding back into every package.
                const listed: Workspace[] = JSON.parse(
                    output(
                        "pnpm",
                        ...Array.from(
                            roots,
                            (root) => "--filter=...{./" + root + "}",
                        ),
                        "list",
                        "--depth=-1",
                        "--json",
                    ),
                );
                workspaces = listed.map(({ name, path }) => ({
                    name,
                    path: relative(process.cwd(), path),
                }));
            }
            if (
                ![...roots].every((root) =>
                    workspaces.some((pkg) => pkg.path === root),
                )
            )
                return full;
        } catch {
            console.warn(
                "Cannot resolve affected workspaces. Running all checks.",
            );
            return full;
        }
    }
    const wide = files.some(
        (file) => sharedInput(file) || policy.fullPackage?.(file),
    );
    return {
        full: false,
        base,
        files,
        packages: workspaces.filter((pkg) => pkg.path),
        root: workspaces.some((pkg) => !pkg.path),
        vitest: wide ? [] : ["--changed", base, "--passWithNoTests"],
    };
}

function runScript(pm: PackageManager, script: string, ...args: string[]) {
    if (pm === "bun")
        execFileSync("bun", ["run", script, ...args], { stdio: "inherit" });
    else execFileSync("pnpm", [script, ...args], { stdio: "inherit" });
}

function runBin(pm: PackageManager, bin: string, ...args: string[]) {
    if (pm === "bun")
        execFileSync("bun", ["x", bin, ...args], { stdio: "inherit" });
    else execFileSync("pnpm", ["exec", bin, ...args], { stdio: "inherit" });
}

type Options = Policy & {
    units?: "root" | "turbo";
    checks?: (plan: ChangedPlan) => void;
    intact?: (name: string) => boolean;
};

export function checkChanged(options: Options = {}, plan = changedPlan(options)) {
    if (!plan.full && !plan.files.length) {
        console.log("No affected packages.");
        return;
    }
    const pm = detectPackageManager();
    if (options.checks) options.checks(plan);
    else if (plan.full) runScript(pm, "quality");
    else {
        const paths = plan.packages.map((pkg) => pkg.path);
        runBin(
            pm,
            "turbo",
            "run",
            "check",
            "--only",
            ...plan.packages.map((pkg) => "--filter=" + pkg.name),
        );
        const manifest: PackageManifest = JSON.parse(
            readFileSync("package.json", "utf8"),
        );
        if (plan.root) {
            if (typeof manifest.scripts?.["check:effect"] === "string")
                runScript(pm, "check:effect");
            else runBin(pm, "tsc", "--noEmit");
            paths.push("scripts");
        }
        const lint =
            typeof manifest.scripts?.["lint:changed"] === "string"
                ? "lint:changed"
                : "lint";
        runScript(pm, lint, ...paths);
        runBin(pm, "oxfmt", "--check", ...paths);
    }
    if (plan.full || (options.units === "turbo" && plan.root))
        return runScript(pm, "test:unit");
    if (options.units !== "turbo") {
        return runScript(
            pm,
            "test:unit",
            ...plan.packages.map((pkg) => pkg.path + "/"),
            ...(plan.root ? ["scripts/"] : []),
            ...(plan.vitest.length ? plan.vitest : ["--passWithNoTests"]),
        );
    }
    const changed: string[] = [];
    const intact: string[] = [];
    for (const pkg of plan.packages) {
        const group =
            plan.vitest.length && !options.intact?.(pkg.name) ? changed : intact;
        group.push("--filter=" + pkg.name);
    }
    for (const group of [changed, intact]) {
        if (group.length)
            runBin(
                pm,
                "turbo",
                "run",
                "test:unit",
                "--concurrency=1",
                ...group,
                ...(group === changed ? ["--", ...plan.vitest] : []),
            );
    }
}
