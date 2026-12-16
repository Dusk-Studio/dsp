import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { relative } from "node:path";

type Workspace = { name: string; path: string };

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
        /^(?:package\.json|pnpm-(?:lock|workspace)\.yaml|\.npmrc|\.gitmodules|\.pnpmfile\.cjs|turbo\.jsonc?|tsconfig(?:\.[^/]+)?\.json|knip\.jsonc?|\.ox(?:lint|fmt)rc\.json|bunfig\.toml)$/.test(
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
        /(?:^|[./-])(?:runtime|composition|harness|testing|setup|config|tsconfig|vitest|vite|turbo|pnpm-lock)(?:[./-]|$)/.test(
            file,
        )
    );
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

function run(...args: string[]) {
    execFileSync("pnpm", args, { stdio: "inherit" });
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
    if (options.checks) options.checks(plan);
    else if (plan.full) run("quality");
    else {
        const paths = plan.packages.map((pkg) => pkg.path);
        run(
            "exec",
            "turbo",
            "run",
            "check",
            "--only",
            ...plan.packages.map((pkg) => "--filter=" + pkg.name),
        );
        if (plan.root) {
            run("exec", "tsc", "--noEmit");
            paths.push("scripts");
        }
        run("lint", ...paths);
        run("exec", "oxfmt", "--check", ...paths);
    }
    if (plan.full || (options.units === "turbo" && plan.root))
        return run("test:unit");
    if (options.units !== "turbo") {
        return run(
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
            run(
                "exec",
                "turbo",
                "run",
                "test:unit",
                "--concurrency=1",
                ...group,
                ...(group === changed ? ["--", ...plan.vitest] : []),
            );
    }
}
