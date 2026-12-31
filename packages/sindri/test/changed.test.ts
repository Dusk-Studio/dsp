import { execFileSync, spawnSync } from "node:child_process";
import {
    chmodSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, expect, test } from "vitest";

import type { ChangedPlan } from "../changed.ts";

const cli = fileURLToPath(new URL("../changed-cli.ts", import.meta.url));
const moduleUrl = new URL("../changed.ts", import.meta.url).href;
const vitest = fileURLToPath(
    new URL("../node_modules/vitest/vitest.mjs", import.meta.url),
);
const roots: string[] = [];

afterEach(() => {
    for (const root of roots.splice(0))
        rmSync(root, { recursive: true, force: true });
});

function fixture(format = false, rootConsumer = false) {
    const cwd = mkdtempSync(join(tmpdir(), "dsp-changed-"));
    roots.push(cwd);
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        PATH:
            fileURLToPath(
                new URL("../../../node_modules/.bin", import.meta.url),
            ) +
            ":" +
            process.env.PATH,
    };
    for (const key of [
        "TURBO_ROOT_TURBO_JSON",
        "TURBO_TOKEN",
        "TURBO_TEAM",
        "TURBO_API",
        "TURBO_REMOTE_CACHE_SIGNATURE_KEY",
        "GITHUB_EVENT_NAME",
        "GITHUB_EVENT_PATH",
        "CI_TREE_PROOF",
        "VITEST",
        "VITEST_POOL_ID",
        "VITEST_WORKER_ID",
    ])
        delete env[key];
    function write(file: string, value = "") {
        const path = join(cwd, file);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, value);
    }
    function git(...args: string[]) {
        return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    }
    write(".gitignore", "node_modules/\n.turbo/\n");
    write(
        "turbo.json",
        '{"agentGuidance":false,"tasks":{"check":{},"test:unit":{}}}',
    );
    write("pnpm-workspace.yaml", "packages: ['packages/*', 'apps/*']\n");
    write(
        "package.json",
        JSON.stringify({
            name: "root",
            dependencies: rootConsumer ? { lib: "workspace:*" } : {},
            packageManager: "pnpm@12.4.2",
            scripts: {
                quality: "echo quality",
                lint: "exit 1",
                "lint:changed":
                    'bun "' +
                    fileURLToPath(new URL("../cli.ts", import.meta.url)) +
                    '" lint',
                "test:unit":
                    'node "' + vitest + '" run --globals --reporter=verbose',
            },
        }),
    );
    const scripts = {
        check: "echo checked",
        "test:unit": 'node "' + vitest + '" run --globals --reporter=verbose',
    };
    write("packages/lib/package.json", JSON.stringify({ name: "lib", scripts }));
    write(
        "apps/web/package.json",
        JSON.stringify({
            name: "web",
            dependencies: { lib: "workspace:*" },
            scripts,
        }),
    );
    write(
        "apps/other/package.json",
        JSON.stringify({ name: "other", scripts: { check: "exit 1" } }),
    );
    write("packages/lib/value.ts", "export const value = 0");
    write(
        "apps/web/use.test.ts",
        'import {value} from "../../packages/lib/value.ts"; test("reads value", () => expect(value).toBe(1))',
    );
    write(
        "packages/lib/unrelated.test.ts",
        'test("unrelated failure", () => expect(false).toBe(true))',
    );
    write(
        "apps/other/other.test.ts",
        'test("other failure", () => expect(false).toBe(true))',
    );
    git("init", "-q");
    if (format) {
        write(".oxlintrc.json", '{"rules":{"eslint/no-debugger":"error"}}');
        write(
            "sindri.config.ts",
            `export default {
            project: {name: "fixture"},
            quality: {exceptions: [{
                rule: "oxlint/eslint/no-debugger",
                reason: "Existing breakpoints",
                files: {"apps/web/legacy.ts": 1, "apps/other/other.test.ts": 1},
            }]},
        };`,
        );
        write("apps/web/legacy.ts", "debugger;");
        execFileSync("oxfmt", ["apps", "packages"], { cwd, env });
        // A nested pnpm invocation may generate a lockfile. Only explicit
        // lockfile tests should treat it as an input to the next invocation.
        write(".gitignore", "node_modules/\n.turbo/\npnpm-lock.yaml\n");
    }
    git("add", ".");
    git(
        "-c",
        "user.name=Tester",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-qm",
        "base",
    );
    const base = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", base);
    function plan(extra: NodeJS.ProcessEnv = {}, policy = ""): ChangedPlan {
        return JSON.parse(
            execFileSync(
                "node",
                [
                    "--input-type=module",
                    "-e",
                    `import {changedPlan} from "${moduleUrl}"; console.log(JSON.stringify(changedPlan(${policy})))`,
                ],
                { cwd, env: { ...env, ...extra }, encoding: "utf8" },
            ),
        );
    }
    function run(extra: NodeJS.ProcessEnv = {}, ...args: string[]) {
        const result = spawnSync("bun", [cli, ...args], {
            cwd,
            env: { ...env, ...extra },
            encoding: "utf8",
        });
        return { status: result.status, output: result.stdout + result.stderr };
    }
    return { write, git, plan, run, base, cwd, env };
}

test("Vitest follows imports across workspaces and widens only affected packages on harness edits", () => {
    const { write, run } = fixture(true);
    write("packages/lib/value.ts", "export const value = 1;\n");
    const scoped = run();
    expect(scoped.status, scoped.output).toBe(0);
    expect(scoped.output).toContain("Ran: oxlint");
    expect(scoped.output).toContain("reads value");
    expect(scoped.output).not.toContain("unrelated failure");
    write("packages/lib/test/support.ts", "export {};\n");
    const wide = run();
    expect(wide.status).not.toBe(0);
    expect(wide.output).toContain("unrelated failure");
    expect(wide.output).not.toContain("other failure");
}, 20000);

test("pushes run every suite even on a clean tree", () => {
    const { run } = fixture();
    const result = run({
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: "refs/heads/main",
    });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("other failure");
}, 15000);

test.each([
    "runtime/index.ts",
    "src/runtime.server.ts",
    "vitest.unit.config.ts",
    "testing/fixture.ts",
    "testkit/auth.ts",
    "src/__fixtures__/data.ts",
])("runs full affected packages for %s", (file) => {
    const { write, plan } = fixture();
    write("packages/lib/" + file);
    expect(plan()).toMatchObject({
        full: false,
        vitest: [],
        packages: expect.arrayContaining([
            { name: "web", path: "apps/web" },
            { name: "lib", path: "packages/lib" },
        ]),
    });
});

test("uses the PR base, keeps both sides of moves and falls back on missing history", () => {
    const { write, git, plan, cwd, base } = fixture();
    git("mv", "packages/lib/value.ts", "apps/other/value.ts");
    const event = {
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: join(cwd, ".git/event.json"),
    };
    write(
        ".git/event.json",
        JSON.stringify({ pull_request: { base: { sha: base } } }),
    );
    expect(plan(event)).toMatchObject({
        full: false,
        base,
        files: ["apps/other/value.ts", "packages/lib/value.ts"],
        vitest: [],
    });
    expect(plan({ ...event, CI_TREE_PROOF: "rejected" })).toEqual({ full: true });
    write(
        ".git/event.json",
        JSON.stringify({ pull_request: { base: { sha: "a".repeat(40) } } }),
    );
    expect(plan(event)).toEqual({ full: true });
});

test("skips docs, includes untracked tests and widens for dependency changes", () => {
    const { write, plan, base } = fixture();
    write("AGENTS.md");
    write("docs/10-verification.md");
    write("CLAUDE.md");
    write("packages/lib/runtime/README.md");
    write("scripts/notes.MD");
    write("docs/example.ts");
    write("LICENSE");
    write(".gitignore", "node_modules/\n.turbo/\nlogs/\n");
    expect(plan()).toMatchObject({ full: false, files: [] });
    write("packages/lib/test/extra.test.ts");
    expect(plan()).toMatchObject({
        full: false,
        vitest: ["--changed", base, "--passWithNoTests"],
    });
    write("pnpm-lock.yaml");
    expect(plan()).toEqual({ full: true });
});

test("fullWorkspace opts native sources into full checks and leaves the examples in docs alone", () => {
    const { write, plan } = fixture();
    const policy = '{ fullWorkspace: file => file.endsWith(".rs") }';
    write("docs/example.rs");
    expect(plan({}, policy)).toMatchObject({ full: false, files: [] });
    write("native/src/lib.rs");
    expect(plan()).toMatchObject({ full: false, files: [] });
    expect(plan({}, policy)).toEqual({ full: true });
});

test("an unstaged DSP revision forces full checks even when Git ignores submodules", () => {
    const { git, plan, write } = fixture();
    const pin = "packages/dusk-shared";
    const author = [
        "-c",
        "user.name=Tester",
        "-c",
        "user.email=test@example.com",
    ];
    git(
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        "-q",
        fixture().cwd,
        pin,
    );
    git(...author, "commit", "-qm", "pin DSP");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("config", "diff.ignoreSubmodules", "all");
    write("docs/guide.md");
    expect(plan()).toMatchObject({ full: false, files: [] });

    git("-C", pin, ...author, "commit", "--allow-empty", "-qm", "change DSP");
    expect(plan()).toEqual({ full: true });
});

test("Tessera instructions and verification docs skip quality and tests", () => {
    const { write, run } = fixture();
    write("AGENTS.md");
    write("docs/10-verification.md");
    const result = run();
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain("No affected packages.");
    expect(result.output).not.toContain("quality");
});

test.each([
    "package.json",
    "tsconfig.strict.json",
    "turbo.json",
    ".github/workflows/ci.yml",
    "scripts/ci.ts",
    "packages/dusk-shared",
    "packages/removed/index.ts",
])("widens mixed inputs for %s", (file) => {
    const { write, plan } = fixture();
    write("packages/lib/extra.ts");
    write(file, "{}");
    expect(plan()).toEqual({ full: true });
});

test("Turbo sends Vitest the PR base and honors counted lint in affected workspaces", () => {
    const { write, run, base, cwd } = fixture(true);
    write("packages/lib/value.ts", "export const value = 1;\n");
    write(
        ".git/event.json",
        JSON.stringify({ pull_request: { base: { sha: base } } }),
    );
    const result = run(
        {
            GITHUB_EVENT_NAME: "pull_request",
            GITHUB_EVENT_PATH: join(cwd, ".git/event.json"),
        },
        "--turbo",
    );
    expect(result.output).toContain("Ran: oxlint");
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain("reads value");
    expect(result.output).not.toContain("unrelated failure");
}, 20000);

test("Turbo includes root tests when the root depends on a changed package", () => {
    const { write, git, plan, cwd, env } = fixture(false, true);
    write(
        "scripts/consumer.test.ts",
        'test("root consumer failure", () => expect(false).toBe(true))',
    );
    git("add", "scripts");
    git(
        "-c",
        "user.name=Tester",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-qm",
        "root test",
    );
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    write("packages/lib/value.ts", "export const value = 1;");
    expect(plan()).toMatchObject({ full: false, root: true });
    const result = spawnSync(
        "node",
        [
            "--input-type=module",
            "-e",
            'import {checkChanged} from "' +
                moduleUrl +
                '"; checkChanged({units:"turbo",checks() {}})',
        ],
        { cwd, env, encoding: "utf8" },
    );
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toContain("root consumer failure");
}, 15000);

function bunOnlyBinDir() {
    const dir = mkdtempSync(join(tmpdir(), "dsp-changed-bun-path-"));
    roots.push(dir);
    for (const tool of [
        "bun",
        "git",
        "env",
        "sh",
        "bash",
        "flock",
        "mkdir",
        "rm",
        "cat",
        "mkfifo",
        "tr",
        "head",
        "cut",
        "wc",
        "sed",
        "grep",
    ]) {
        try {
            const target = realpathSync(
                execFileSync("which", [tool], { encoding: "utf8" }).trim(),
            );
            symlinkSync(target, join(dir, tool));
        } catch {
            // Optional POSIX utility absent in this environment.
        }
    }
    return dir;
}

function bunFixture(
    options: {
        workspaces?: string[] | { packages: string[] } | null;
        rootDeps?: Record<string, string>;
        failCheck?: boolean;
        lockfile?: boolean;
    } = {},
) {
    const {
        workspaces = ["packages/*", "apps/*"],
        rootDeps = {},
        failCheck = false,
        lockfile = true,
    } = options;
    const cwd = mkdtempSync(join(tmpdir(), "dsp-changed-bun-"));
    roots.push(cwd);
    const binDir = bunOnlyBinDir();
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: binDir,
    };
    for (const key of [
        "TURBO_ROOT_TURBO_JSON",
        "TURBO_TOKEN",
        "TURBO_TEAM",
        "TURBO_API",
        "TURBO_REMOTE_CACHE_SIGNATURE_KEY",
        "GITHUB_EVENT_NAME",
        "GITHUB_EVENT_PATH",
        "CI_TREE_PROOF",
        "VITEST",
        "VITEST_POOL_ID",
        "VITEST_WORKER_ID",
    ])
        delete env[key];
    function write(file: string, value = "") {
        const path = join(cwd, file);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, value);
    }
    function writeBin(name: string, body: string) {
        const path = join(cwd, "node_modules/.bin", name);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, `#!/usr/bin/env sh\n${body}\n`);
        chmodSync(path, 0o755);
    }
    function git(...args: string[]) {
        return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    }
    const logFile = join(cwd, ".git/cmd.log");
    write(".git/log.sh", `printf '%s\\n' "$*" >> "${logFile}"\n`);
    write(".gitignore", "node_modules/\n.turbo/\n");
    if (lockfile)
        write(
            "bun.lock",
            '{"lockfileVersion":1,"workspaces":{"":{}},"packages":{}}\n',
        );
    const rootPkg: Record<string, unknown> = {
        name: "root",
        packageManager: "bun@1.3.14",
        dependencies: rootDeps,
        scripts: {
            ...(rootDeps["@effect/tsgo"]
                ? { "check:effect": "effect-tsgo tsrs --noEmit" }
                : {}),
            quality: `sh .git/log.sh script:quality${failCheck ? " && exit 1" : ""}`,
            lint: "sh .git/log.sh script:lint",
            "test:unit": "sh .git/log.sh script:test:unit",
        },
    };
    if (workspaces !== null) rootPkg.workspaces = workspaces;
    write("package.json", JSON.stringify(rootPkg, null, 2) + "\n");
    write("packages/c/package.json", JSON.stringify({ name: "pkg-c" }) + "\n");
    write(
        "packages/b/package.json",
        JSON.stringify({
            name: "pkg-b",
            dependencies: { "pkg-c": "workspace:*" },
        }) + "\n",
    );
    write(
        "apps/a/package.json",
        JSON.stringify({
            name: "app-a",
            devDependencies: { "pkg-b": "workspace:*" },
        }) + "\n",
    );
    write(
        "apps/other/package.json",
        JSON.stringify({ name: "app-other" }) + "\n",
    );
    write("packages/c/index.ts", "export const c = 1;\n");
    write("packages/b/index.ts", "export const b = 1;\n");
    write("apps/a/index.ts", "export const a = 1;\n");
    write("apps/other/index.ts", "export const other = 1;\n");
    writeBin(
        "turbo",
        `printf '%s\\n' "bin:turbo $*" >> "${logFile}"${failCheck ? "\nexit 1" : ""}`,
    );
    writeBin(
        "effect-tsgo",
        `printf '%s\\n' "bin:effect-tsgo $*" >> "${logFile}"`,
    );
    writeBin("tsc", `printf '%s\\n' "bin:tsc $*" >> "${logFile}"`);
    writeBin("oxfmt", `printf '%s\\n' "bin:oxfmt $*" >> "${logFile}"`);
    git("init", "-q");
    git("add", ".");
    git(
        "-c",
        "user.name=Tester",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-qm",
        "base",
    );
    const base = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", base);

    function plan(
        extra: NodeJS.ProcessEnv = {},
        runtime: "bun" | "node" = "bun",
    ): ChangedPlan {
        const execPath =
            runtime === "bun" ? join(binDir, "bun") : process.execPath;
        const args =
            runtime === "bun"
                ? [
                      "-e",
                      'import {changedPlan} from "' +
                          moduleUrl +
                          '"; console.log(JSON.stringify(changedPlan()))',
                  ]
                : [
                      "--input-type=module",
                      "-e",
                      'import {changedPlan} from "' +
                          moduleUrl +
                          '"; console.log(JSON.stringify(changedPlan()))',
                  ];
        return JSON.parse(
            execFileSync(execPath, args, {
                cwd,
                env: { ...env, ...extra },
                encoding: "utf8",
            }),
        );
    }
    function run(extra: NodeJS.ProcessEnv = {}, ...args: string[]) {
        rmSync(logFile, { force: true });
        const result = spawnSync(join(binDir, "bun"), [cli, ...args], {
            cwd,
            env: { ...env, ...extra },
            encoding: "utf8",
        });
        const commands = (() => {
            try {
                return readFileSync(logFile, "utf8")
                    .trim()
                    .split("\n")
                    .filter(Boolean)
                    .map((line) => line.trim());
            } catch {
                return [];
            }
        })();
        return {
            status: result.status,
            output: result.stdout + result.stderr,
            commands,
        };
    }
    return { write, git, plan, run, base, cwd, env };
}

test.each([
    ["array", ["packages/*", "apps/*"]],
    ["object", { packages: ["packages/*", "apps/*"] }],
])(
    "Bun mode discovers transitive dependents (%s workspaces) without pnpm on PATH",
    (_kind, workspaces) => {
        const repo = bunFixture({ workspaces });
        expect(spawnSync("pnpm", ["-v"], { env: repo.env }).error).toMatchObject({
            code: "ENOENT",
        });
        repo.write("packages/c/index.ts", "export const c = 2;\n");

        for (const runtime of ["bun", "node"] as const) {
            const p = repo.plan({}, runtime);
            expect(p).toMatchObject({
                full: false,
                base: repo.base,
                root: false,
                files: ["packages/c/index.ts"],
                vitest: ["--changed", repo.base, "--passWithNoTests"],
            });
            if (!p.full) {
                expect(p.packages).toHaveLength(3);
                expect(p.packages).toEqual(
                    expect.arrayContaining([
                        { name: "pkg-c", path: "packages/c" },
                        { name: "pkg-b", path: "packages/b" },
                        { name: "app-a", path: "apps/a" },
                    ]),
                );
            }
        }
    },
);

test("Bun mode sets root: true when root depends on a changed workspace without expanding unrelated packages", () => {
    const repo = bunFixture({ rootDeps: { "pkg-b": "workspace:*" } });
    repo.write("packages/c/index.ts", "export const c = 2;\n");
    const p = repo.plan();
    expect(p).toMatchObject({ full: false, root: true });
    if (!p.full) {
        expect(p.packages.map((pkg) => pkg.name).sort()).toEqual([
            "app-a",
            "pkg-b",
            "pkg-c",
        ]);
    }
});

test("Bun mode triggers full fallback on bun.lock or missing workspaces config", () => {
    const withLock = bunFixture();
    withLock.write("bun.lock", '{"lockfileVersion":1,"workspaces":{}}\n');
    expect(withLock.plan()).toEqual({ full: true });

    const missingWorkspaces = bunFixture({ workspaces: null });
    missingWorkspaces.write("packages/c/index.ts", "export const c = 2;\n");
    expect(missingWorkspaces.plan()).toEqual({ full: true });
});

test("Bun mode executes selected checks and unit tests (root and turbo) without pnpm on PATH", () => {
    const repo = bunFixture({ rootDeps: { "pkg-b": "workspace:*" } });
    repo.write("packages/c/index.ts", "export const c = 2;\n");

    const rootRun = repo.run();
    expect(rootRun.status, rootRun.output).toBe(0);
    expect(rootRun.commands).toEqual([
        "bin:turbo run check --only --filter=pkg-c --filter=pkg-b --filter=app-a",
        "bin:tsc --noEmit",
        "script:lint packages/c packages/b apps/a scripts",
        "bin:oxfmt --check packages/c packages/b apps/a scripts",
        `script:test:unit packages/c/ packages/b/ apps/a/ scripts/ --changed ${repo.base} --passWithNoTests`,
    ]);

    const turboRootRun = repo.run({}, "--turbo");
    expect(turboRootRun.status, turboRootRun.output).toBe(0);
    expect(turboRootRun.commands).toEqual([
        "bin:turbo run check --only --filter=pkg-c --filter=pkg-b --filter=app-a",
        "bin:tsc --noEmit",
        "script:lint packages/c packages/b apps/a scripts",
        "bin:oxfmt --check packages/c packages/b apps/a scripts",
        "script:test:unit",
    ]);

    const effect = bunFixture({
        rootDeps: { "pkg-b": "workspace:*", "@effect/tsgo": "0.67.1" },
    });
    effect.write("packages/c/index.ts", "export const c = 2;\n");
    const checked = effect.run();
    expect(checked.status, checked.output).toBe(0);
    expect(checked.commands).toContain("bin:effect-tsgo tsrs --noEmit");
    expect(checked.commands).not.toContain("bin:tsc --noEmit");

    const nonRoot = bunFixture();
    nonRoot.write("packages/c/index.ts", "export const c = 2;\n");
    const turboScoped = nonRoot.run({}, "--turbo");
    expect(turboScoped.status, turboScoped.output).toBe(0);
    expect(turboScoped.commands).toEqual([
        "bin:turbo run check --only --filter=pkg-c --filter=pkg-b --filter=app-a",
        "script:lint packages/c packages/b apps/a",
        "bin:oxfmt --check packages/c packages/b apps/a",
        `bin:turbo run test:unit --concurrency=1 --filter=pkg-c --filter=pkg-b --filter=app-a -- --changed ${nonRoot.base} --passWithNoTests`,
    ]);
});

test("Bun mode propagates check failures and runs full fallback commands on root edits", () => {
    const failing = bunFixture({ failCheck: true });
    failing.write("packages/c/index.ts", "export const c = 2;\n");
    const failed = failing.run();
    expect(failed.status).not.toBe(0);
    expect(failed.commands).toEqual([
        "bin:turbo run check --only --filter=pkg-c --filter=pkg-b --filter=app-a",
    ]);

    const fullFallback = bunFixture();
    fullFallback.write("bun.lock", '{"lockfileVersion":1,"workspaces":{}}\n');
    const full = fullFallback.run();
    expect(full.status, full.output).toBe(0);
    expect(full.commands).toEqual(["script:quality", "script:test:unit"]);
});
