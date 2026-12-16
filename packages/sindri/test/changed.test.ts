import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
                lint: "echo lint",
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
    function plan(extra: NodeJS.ProcessEnv = {}): ChangedPlan {
        return JSON.parse(
            execFileSync(
                "node",
                [
                    "--input-type=module",
                    "-e",
                    'import {changedPlan} from "' +
                        moduleUrl +
                        '"; console.log(JSON.stringify(changedPlan()))',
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

test("Turbo sends Vitest the base in each affected workspace", () => {
    const { write, run } = fixture(true);
    write("packages/lib/value.ts", "export const value = 1;\n");
    const result = run({}, "--turbo");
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
