import { execFileSync, spawnSync } from "node:child_process";
import {
    closeSync,
    mkdtempSync,
    mkdirSync,
    openSync,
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

const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
const roots: string[] = [];

afterEach(() => {
    for (const root of roots.splice(0))
        rmSync(root, { force: true, recursive: true });
});

function fixture(config: Record<string, unknown>, files: Record<string, string>) {
    const root = mkdtempSync(join(tmpdir(), "sindri-test-"));
    roots.push(root);
    function write(file: string, text: string) {
        const path = join(root, file);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, text);
    }
    function git(...args: string[]) {
        const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
        if (result.status !== 0) throw new Error(result.stderr);
        return result.stdout;
    }
    write("package.json", '{"name":"fixture","type":"module"}\n');
    write(
        "knip.json",
        '{"entry":["**/*.ts"],"project":["**/*.ts"],"typescript":false}\n',
    );
    write(
        "sindri.config.ts",
        `export default ${JSON.stringify({ project: { name: "fixture" }, ...config }, null, 2)};\n`,
    );
    for (const [file, text] of Object.entries(files)) write(file, text);
    git("init", "--quiet");
    git("add", ".");
    git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--quiet",
        "-m",
        "fixture",
    );
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        TURBO_SCM_BASE: "",
        GITHUB_ACTIONS: "",
    };
    return {
        git,
        root,
        write,
        env,
        oxlintReport(output: string) {
            write(".git/oxlint-report.json", output);
            write(
                ".git/oxlint-report.mjs",
                `import { readFileSync, writeFileSync } from "node:fs";
if (process.argv[1]?.endsWith("/oxlint/bin/oxlint")) {
    writeFileSync(1, readFileSync(new URL("./oxlint-report.json", import.meta.url)));
    process.exit(1);
}
`,
            );
            write("bunfig.toml", 'preload = ["./.git/oxlint-report.mjs"]\n');
            write(".git/info/exclude", "bunfig.toml\n");
        },
        knipSeam(source: string) {
            write(
                ".git/knip-seam.mjs",
                `Bun.plugin({
    name: "knip-seam",
    setup(build) {
        build.onLoad({ filter: /\\/knip\\/dist\\/plugins\\.js$/ }, () => {
            ${source}
        });
    },
});
`,
            );
            write("bunfig.toml", 'preload = ["./.git/knip-seam.mjs"]\n');
            write(".git/info/exclude", "bunfig.toml\n");
        },
        read: (file: string) => readFileSync(join(root, file), "utf8"),
        run(...flags: string[]) {
            const log = join(root, ".git", "quality.log");
            const fd = openSync(log, "w");
            const args =
                flags[0] === "lint" ||
                flags[0] === "owner-cycles" ||
                flags[0] === "commit-msg"
                    ? flags
                    : ["quality", ...flags];
            try {
                const result = spawnSync("bun", [cli, ...args], {
                    cwd: root,
                    env,
                    stdio: ["ignore", fd, fd],
                    timeout: 10_000,
                });
                if (result.status === null && result.error) throw result.error;
                return { code: result.status, output: readFileSync(log, "utf8") };
            } finally {
                closeSync(fd);
            }
        },
    };
}

function largeOxlintReport() {
    // Exceeds Node's default 1 MiB child-process maxBuffer while keeping decode fast.
    const detail = "detail ".repeat(16_000);
    const diagnostics = Array.from({ length: 12 }, (_, index) => ({
        code: "typescript(strict-boolean-expressions)",
        filename: index === 0 ? "staged.ts" : "untouched.ts",
        message: `Unexpected any value in conditional. ${detail}`,
        labels: [
            {
                span: {
                    offset: index,
                    length: 1,
                    line: index === 0 || index === 11 ? null : index + 1,
                    column: null,
                },
            },
        ],
    }));
    return JSON.stringify({ diagnostics });
}

test("decodes large Oxlint reports with null locations", () => {
    const repo = fixture(
        {},
        {
            ".prettierignore": "**/*\n",
            "staged.ts": "export {};\n",
            "untouched.ts": "export {};\n",
        },
    );
    repo.oxlintReport(largeOxlintReport());
    const full = repo.run("--json");
    expect(full.code, full.output).toBe(1);
    const parsed = JSON.parse(full.output);
    expect(parsed).toMatchObject({ toolFailures: [] });
    expect(parsed.diagnostics).toHaveLength(12);
});

test("selects staged findings from large Oxlint reports with null locations", () => {
    const repo = fixture(
        {},
        {
            ".prettierignore": "**/*\n",
            "staged.ts": "export {};\n",
            "untouched.ts": "export {};\n",
        },
    );
    repo.oxlintReport(largeOxlintReport());
    repo.write("staged.ts", "// Selected change\nexport {};\n");
    repo.git("add", "staged.ts");
    const staged = repo.run("--staged", "--json");
    expect(staged.code, staged.output).toBe(1);
    expect(JSON.parse(staged.output)).toMatchObject({
        diagnostics: [
            {
                checkKey: "builtin:oxlint",
                tool: "oxlint",
                rule: "typescript/strict-boolean-expressions",
                file: "staged.ts",
                line: 1,
            },
        ],
        toolFailures: [],
    });
});

test("passes staged mode when a large Oxlint report has no staged findings", () => {
    const repo = fixture(
        {},
        {
            ".prettierignore": "**/*\n",
            "staged.ts": "export {};\n",
            "untouched.ts": "export {};\n",
        },
    );
    repo.oxlintReport(largeOxlintReport());
    const empty = repo.run("--staged", "--json");
    expect(empty.code, empty.output).toBe(0);
    expect(JSON.parse(empty.output)).toMatchObject({
        diagnostics: [],
        toolFailures: [],
    });
});

test("keeps malformed Oxlint reports as tool failures in staged mode", () => {
    const repo = fixture({}, { "untouched.ts": "export {};\n" });
    for (const output of [
        "{ invalid JSON",
        JSON.stringify({ diagnostics: [{ filename: "untouched.ts" }] }),
    ]) {
        repo.oxlintReport(output);
        const run = repo.run("--staged", "--json");
        expect(run.code, run.output).toBe(2);
        expect(JSON.parse(run.output)).toMatchObject({
            diagnostics: [],
            toolFailures: [
                {
                    tool: "oxlint",
                    message: expect.stringContaining("invalid JSON report"),
                },
            ],
        });
    }
});

test("reports resolved graph violations at the importing line", () => {
    const repo = fixture(
        {
            source: {
                layers: [
                    { name: "app", files: ["app/**"] },
                    { name: "core", files: ["core/**"] },
                ],
                owners: ["app", "core"],
                exports: true,
                restricted: [{ module: "node:fs", allow: [] }],
            },
        },
        {
            "app/package.json": '{ "name": "app", "exports": "./public.ts" }\n',
            "app/public.ts": '\nimport "../core/public.ts";\n',
            "app/private.ts": "export {};\n",
            "core/package.json": '{ "name": "core", "exports": "./public.ts" }\n',
            "core/public.ts":
                '\nimport "../app/private.ts";\nimport "node:fs";\n',
        },
    );
    const run = repo.run();
    expect(run.code, run.output).toBe(1);
    expect(run.output).toContain("core/public.ts:2 [sindri/layer-direction]");
    expect(run.output).toContain("core/public.ts:2 [sindri/exports]");
    expect(run.output).toContain("app/public.ts:2 [sindri/owner-cycle]");
    expect(run.output).toContain("core/public.ts:3 [sindri/restricted-module]");
});

test("checks unclaimed directories through explicit owners and skips test edges", () => {
    const repo = fixture(
        {
            source: {
                roots: ["logic"],
                owners: ["logic/modules/*"],
                generated: ["logic/generated/**"],
            },
        },
        {
            "logic/modules/a/nested/run.ts":
                'import "../../../runtime/start.ts";\n',
            "logic/runtime/start.ts": 'import "../core/db.ts";\n',
            "logic/core/db.ts":
                'import "../modules/a/index.ts";\nimport "../generated/code.ts";\nimport "../../other/start.ts";\nimport "../test/unit.ts";\n',
            "logic/modules/a/index.ts": "export {};\n",
            "logic/generated/code.ts": 'import "../core/db.ts";\n',
            "other/start.ts": 'import "../logic/core/db.ts";\n',
            "logic/test/unit.ts": 'import "../core/db.ts";\n',
        },
    );
    const run = repo.run("owner-cycles");
    expect(run.code, run.output).toBe(0);
    expect(run.output.trim().split("\n")).toEqual([
        '["logic/core/db.ts","logic/modules/a/index.ts"]',
        '["logic/modules/a/nested/run.ts","logic/runtime/start.ts"]',
        '["logic/runtime/start.ts","logic/core/db.ts"]',
    ]);
});

test("reports a cycle in untouched importers after only an alias changes", () => {
    const repo = fixture(
        { source: { roots: ["logic"] } },
        {
            "logic/a/index.ts": 'import "alias";\n',
            "logic/b/index.ts": 'import "../a/index.ts";\n',
            "tsconfig.json":
                '{"compilerOptions":{"paths":{"alias":["./logic/a/index.ts"]}}}\n',
        },
    );
    repo.write(
        "tsconfig.json",
        '{"compilerOptions":{"paths":{"alias":["./logic/b/index.ts"]}}}\n',
    );
    const changed = repo.run("--changed");
    expect(changed.output).toContain("logic/a/index.ts:1 [sindri/owner-cycle]");
    expect(changed.output).toContain("logic/b/index.ts:1 [sindri/owner-cycle]");
});

test("ratchets exact cyclic imports without owners, including changes inside an SCC", () => {
    const repo = fixture(
        { source: { roots: ["logic"] } },
        {
            "logic/core/db.ts": 'import "../runtime/start.ts";\n',
            "logic/runtime/start.ts": 'import "../tasks/a/run.ts";\n',
            "logic/tasks/a/run.ts": 'import "../../core/db.ts";\n',
            "logic/tasks/a/other.ts": "export {};\n",
        },
    );
    const snapshot = repo.run("owner-cycles");
    expect(snapshot.code, snapshot.output).toBe(0);
    const file = ".sindri-owner-cycles";
    repo.write(file, snapshot.output);
    repo.git("add", file);
    const adopted = repo.run("--staged");
    expect(adopted.code, adopted.output).toBe(0);
    repo.git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-qm",
        "adopt",
    );
    repo.write(
        "logic/runtime/start.ts",
        'import "../tasks/a/run.ts";\nimport "../../logic/core/db.ts";\n',
    );
    const added = repo.run("--changed");
    expect(added.output).toContain(
        "logic/runtime/start.ts:2 [sindri/owner-cycle]",
    );
    expect(added.output).not.toContain(
        "logic/runtime/start.ts:1 [sindri/owner-cycle]",
    );
    repo.write("logic/runtime/start.ts", 'import "../tasks/a/other.ts";\n');
    const swapped = repo.run("--changed");
    expect(swapped.output).toContain(
        "logic/runtime/start.ts:1 [sindri/owner-cycle]",
    );
    expect(swapped.output).toContain("Stale");
    repo.write(file, repo.run("owner-cycles").output);
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
    repo.git("add", file, "logic/runtime/start.ts");
    repo.git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-qm",
        "grow",
    );
    const grown = repo.run("--changed", "--base", "HEAD");
    expect(grown.output).toContain("cannot grow");
    repo.write(".git/shallow", repo.git("rev-parse", "HEAD"));
    repo.env.GITHUB_ACTIONS = "true";
    repo.env.TURBO_SCM_BASE = "origin/main";
    const shallow = repo.run("--changed", "--base", "HEAD");
    expect(shallow.output).toContain("cannot grow against origin/main");
    repo.write("logic/runtime/start.ts", "export {};\n");
    const stale = repo.run("--changed");
    expect(stale.output.match(/Stale/g)).toHaveLength(3);
    repo.write(file, "");
    expect(repo.run("--changed").code).toBe(0);
}, 20000);

test("suppresses up to the exception count and reports a stale count", () => {
    const repo = fixture(
        {
            source: { restricted: [{ module: "node:fs", allow: [] }] },
            quality: {
                exceptions: [
                    {
                        rule: "sindri/restricted-module",
                        files: { "covered.ts": 1, "over.ts": 1, "stale.ts": 2 },
                        reason: "Existing imports",
                    },
                ],
            },
        },
        {
            "covered.ts": 'import "node:fs";\n',
            "over.ts": 'import "node:fs";\nvoid import("node:fs");\n',
            "stale.ts": 'import "node:fs";\n',
        },
    );
    const run = repo.run();
    expect(run.code, run.output).toBe(1);
    expect(run.output).not.toContain("covered.ts:1 [sindri/restricted-module]");
    expect(run.output).not.toContain("over.ts:1 [sindri/restricted-module]");
    expect(run.output).toContain("over.ts:2 [sindri/restricted-module]");
    expect(run.output).toContain("stale.ts:1 [sindri/exception-count]");
    expect(run.output).toContain("covers 2, found 1");
});

test("attributes stale exceptions without graph checks or a working same-name command", () => {
    const repo = fixture(
        {
            quality: {
                commands: [
                    {
                        name: "oxlint",
                        command: ["sindri-test-unavailable-executable"],
                    },
                ],
                exceptions: [
                    {
                        rule: "oxlint/eslint/no-debugger",
                        files: { "clean.ts": 1 },
                        reason: "Existing debugger statement",
                    },
                ],
            },
        },
        { "clean.ts": "export {};\n" },
    );
    const run = repo.run("--json");
    expect(run.code, run.output).toBe(2);
    expect(JSON.parse(run.output)).toMatchObject({
        diagnostics: expect.arrayContaining([
            expect.objectContaining({
                checkKey: "builtin:sindri",
                tool: "sindri",
                rule: "exception-count",
                file: "clean.ts",
            }),
        ]),
        checkRuns: expect.arrayContaining([
            expect.objectContaining({
                checkKey: "builtin:sindri",
                name: "sindri",
                startedAt: expect.any(String),
                finishedAt: expect.any(String),
            }),
        ]),
        checks: ["oxfmt", "oxlint", "knip", "sindri", "oxlint"],
    });
});

test("changed and staged filter graph, Knip, formatter and linter findings", () => {
    const config = {
        source: {
            owners: ["a", "b", "c"],
            restricted: [{ module: "node:fs", allow: [] }],
        },
        quality: {
            commands: [
                {
                    name: "custom",
                    command: [
                        "node",
                        "-e",
                        "console.error('Type mismatch'); process.exit(7)",
                    ],
                },
            ],
        },
    };
    const repo = fixture(config, {
        ".oxfmtrc.json": '{ "printWidth": 320 }\n',
        ".oxlintrc.json": '{ "rules": { "eslint/no-debugger": "error" } }\n',
        // a and b already form a cycle; staging c -> b pulls c into it.
        "a/module.ts": 'import "../b/module.ts";\nimport "../c/module.ts";\n',
        "b/module.ts": 'import "../a/module.ts";\n',
        "c/module.ts": "export {};\n",
        "old/.oxlintrc.json": "{}\n",
        "old/unchanged.ts": 'import "node:fs";\nimport "some-missing-package";\n',
        "staged.ts": "export {};\n",
        "unstaged.ts": "export {};\n",
    });
    const content =
        'import "node:fs";\nimport "some-missing-package";\ndebugger;\nconst  _unformatted=1;\n';
    repo.write("staged.ts", content);
    repo.write("c/module.ts", 'import "../b/module.ts";\n');
    repo.git("add", "staged.ts", "c/module.ts");
    repo.write("unstaged.ts", content);
    for (const [flag, expected] of [
        ["--changed", ["staged.ts", "unstaged.ts"]],
        ["--staged", ["staged.ts"]],
    ] as const) {
        const run = repo.run(flag);
        expect(run.code, run.output).toBe(1);
        for (const file of expected) {
            expect(run.output).toContain(`${file}:1 [sindri/restricted-module]`);
            expect(run.output).toContain(`${file}:2 [knip/unlisted]`);
            expect(run.output).toContain(`${file}:1 [oxfmt/format]`);
            expect(run.output).toContain(`${file}:3 [oxlint/`);
        }
        expect(run.output).not.toContain("unchanged.ts:");
        expect(run.output).toContain("c/module.ts:1 [sindri/owner-cycle]");
        expect(run.output).toContain("a/module.ts:2 [sindri/owner-cycle]");
        if (flag === "--staged") expect(run.output).not.toContain("unstaged.ts:");
        expect(run.output).toContain("[custom/exit] Exited with code 7");
        expect(run.output).toContain("Type mismatch");
        expect(run.output).toContain("Ran: oxfmt, oxlint, knip, sindri, custom");
    }
    repo.write("old/.oxlintrc.json", "{\n");
    const failure = repo.run("--staged");
    expect(failure.code, failure.output).toBe(2);
    expect(failure.output).toContain("Tool failure [oxlint]");
});

test("reports a command that cannot start or dies by signal as a tool failure", () => {
    const repo = fixture(
        {
            quality: {
                commands: [
                    {
                        name: "missing",
                        command: ["sindri-test-unavailable-executable"],
                    },
                    {
                        name: "signal",
                        command: [
                            process.execPath,
                            "-e",
                            "process.kill(process.pid, 'SIGTERM')",
                        ],
                    },
                    {
                        name: "exit1",
                        command: [process.execPath, "-e", "process.exit(1)"],
                    },
                ],
            },
        },
        {},
    );
    const failure = repo.run("--staged");
    expect(failure.code, failure.output).toBe(2);
    expect(failure.output).toContain(
        "Tool failure [missing] Cannot start sindri-test-unavailable-executable",
    );
    expect(failure.output).toContain("Tool failure [signal]");
    expect(failure.output).toContain("[exit1/exit] Exited with code 1");
    expect(failure.output).not.toContain("Tool failure [exit1]");
});

test("writes parsed command failures to JSON while printing human output", () => {
    const repo = fixture(
        {
            quality: {
                commands: [
                    {
                        name: "types",
                        format: "tsc",
                        command: [
                            "node",
                            "-e",
                            `console.log(process.cwd() + '/src/types.ts(4,8): error TS2322: Wrong type\\n  Expected a string.');
                            console.error('error TS5083: Cannot read file.');
                            process.exit(2)`,
                        ],
                    },
                    {
                        name: "app",
                        format: "svelte-check",
                        command: [
                            "node",
                            "-e",
                            `console.log('123 START ' + JSON.stringify(process.cwd() + '/app'));
                            console.log('124 ' + JSON.stringify({
                                type: 'WARNING',
                                filename: 'src/Example.svelte',
                                start: { line: 0, character: 2 },
                                message: 'Unexpected "prop"\\nUse another.',
                                code: 'unused-export-let',
                            }));
                            process.exit(1)`,
                        ],
                    },
                    {
                        name: "unknown",
                        command: [
                            "node",
                            "-e",
                            "console.error('unparsed: ' + 'é'.repeat(40_000)); process.exit(7)",
                        ],
                    },
                    {
                        name: "warning-only",
                        format: "svelte-check",
                        command: [
                            "node",
                            "-e",
                            `console.log('123 START ' + JSON.stringify(process.cwd()));
                            console.log('124 {"type":"WARNING","filename":"src/types.ts","start":{"line":0,"character":0},"message":"Ignored on success"}')`,
                        ],
                    },
                ],
            },
        },
        { "src/types.ts": "export {};\n" },
    );
    const file = ".git/results/sindri.json";
    const run = repo.run("--json-file", file);
    expect(run.code, run.output.slice(0, 1000)).toBe(1);
    expect(run.output).toContain("src/types.ts:4:8 [types/TS2322] Wrong type");
    const report: {
        commandViolations: { name: string; output: string }[];
        checkRuns: { checkKey: string; name: string }[];
    } = JSON.parse(repo.read(file));
    const commandDiagnostics = [
        {
            tool: "app",
            rule: "unused-export-let",
            file: "app/src/Example.svelte",
            line: 1,
            column: 3,
            message: 'Unexpected "prop"\nUse another.',
        },
        {
            tool: "types",
            rule: "TS2322",
            file: "src/types.ts",
            line: 4,
            column: 8,
            message: "Wrong type\n  Expected a string.",
        },
    ];
    expect(report).toMatchObject({
        diagnostics: expect.arrayContaining(
            commandDiagnostics.map((diagnostic) =>
                expect.objectContaining(diagnostic),
            ),
        ),
        commandViolations: [
            { name: "types", code: 2, output: "error TS5083: Cannot read file." },
            { name: "app", code: 1, output: "" },
            {
                name: "unknown",
                code: 7,
                output: expect.stringMatching(
                    /^unparsed: é+\n\[output truncated\]$/,
                ),
            },
        ],
        toolFailures: [],
    });
    expect(report).not.toMatchObject({
        diagnostics: expect.arrayContaining([
            expect.objectContaining({ tool: "warning-only" }),
        ]),
    });
    const raw = report.commandViolations.find(({ name }) => name === "unknown");
    expect(raw?.output).toSatisfy(
        (output: unknown) =>
            typeof output === "string" && Buffer.byteLength(output) <= 64 * 1024,
    );
    const combinedFile = ".git/results/combined.json";
    const json = repo.run("--json", "--json-file", combinedFile);
    expect(json.code).toBe(1);
    const combined: typeof report = JSON.parse(json.output);
    expect(JSON.parse(repo.read(combinedFile))).toEqual(combined);
    const withoutTimings = ({ checkRuns, ...rest }: typeof report) => ({
        ...rest,
        checkRuns: checkRuns.map(({ checkKey, name }) => ({ checkKey, name })),
    });
    expect(withoutTimings(combined)).toEqual(withoutTimings(report));

    for (const mode of ["--changed", "--staged"]) {
        const partial = repo.run(mode, "--json");
        expect(partial.code).toBe(1);
        expect(JSON.parse(partial.output)).toMatchObject({
            diagnostics: commandDiagnostics,
            commandViolations: [
                { name: "types" },
                { name: "app" },
                { name: "unknown" },
            ],
        });
    }
});

test("writes a mode usage error to stdout and replaces the requested JSON file", () => {
    const repo = fixture({}, {});
    const file = ".git/result.json";
    repo.write(file, "{}\n");

    const run = repo.run("--changed", "--staged", "--json", "--json-file", file);

    expect(run.code).toBe(2);
    const result: unknown = JSON.parse(run.output);
    expect(result).toEqual({
        error: {
            code: "USAGE_ERROR",
            message: "--changed and --staged cannot be combined",
        },
    });
    expect(JSON.parse(repo.read(file))).toEqual(result);
});

test("configuration errors name the bad field", () => {
    const repo = fixture(
        { quality: { commands: [{ name: "broken", command: [] }] } },
        {},
    );
    const run = repo.run("--json");
    expect(run.code, run.output).toBe(2);
    expect(run.output).toContain('"code":"CONFIG_ERROR"');
    expect(run.output).toContain('"path":"quality.commands[0].command[0]"');
    const file = ".git/result.json";
    const human = repo.run("--json-file", file);
    expect(human.code).toBe(2);
    expect(human.output).toContain("quality.commands[0].command[0]");
    expect(JSON.parse(repo.read(file))).toEqual(JSON.parse(run.output));
});

test.each([
    {
        script: "pnpm exec dsp-heavy tsc -p .",
        binary: "tsc",
        dependency: "@typescript/native",
    },
    {
        script: "dsp-heavy svelte-check",
        binary: "svelte-check",
        dependency: "svelte-check",
    },
    {
        script: "DSP_HEAVY_SLOTS=1 pnpm exec dsp-heavy oxlint --type-aware",
        binary: "oxlint",
        dependency: "oxlint",
    },
    {
        script: "dsp-heavy expo-doctor && echo done",
        binary: "expo-doctor",
        dependency: "expo-doctor",
    },
])(
    "Knip resolves the wrapped binary in $script without hiding unused dependencies",
    ({ script, binary, dependency }) => {
        const repo = fixture(
            {},
            {
                ".prettierignore": "**/*\n",
                "package.json": JSON.stringify({
                    name: "fixture",
                    type: "module",
                    scripts: { check: script },
                    devDependencies: {
                        "@dusk/sindri": "1.0.0",
                        [dependency]: "1.0.0",
                        "unused-tool": "1.0.0",
                    },
                }),
                "index.ts": "export {};\n",
                "node_modules/@dusk/sindri/package.json": JSON.stringify({
                    name: "@dusk/sindri",
                    bin: { "dsp-heavy": "heavy-cli.js" },
                }),
                [`node_modules/${dependency}/package.json`]: JSON.stringify({
                    name: dependency,
                    bin: { [binary]: "cli.js" },
                }),
                "node_modules/unused-tool/package.json": JSON.stringify({
                    name: "unused-tool",
                    bin: { "unused-tool": "cli.js" },
                }),
            },
        );
        const run = repo.run("--json");
        expect(run.code, run.output).toBe(1);
        const report = JSON.parse(run.output);
        expect(report.toolFailures).toEqual([]);
        expect(
            report.diagnostics.filter(
                ({ tool }: { tool: string }) => tool === "knip",
            ),
        ).toEqual([
            expect.objectContaining({
                rule: "devDependencies",
                message: "devDependencies: unused-tool",
            }),
        ]);
    },
);

test.each([
    'return { contents: "export {};", loader: "js" };',
    'throw new Error("Module moved");',
])("fails loudly when Knip's wrapper parser seam disappears: %s", (source) => {
    const repo = fixture({}, { "index.ts": "export {};\n" });
    repo.knipSeam(source);
    const run = repo.run("--json");
    expect(run.code, run.output).toBe(2);
    expect(JSON.parse(run.output)).toMatchObject({
        toolFailures: [
            {
                tool: "knip",
                message: expect.stringMatching(
                    /Knip 6\.45\.1: missing argument-parser seam dist\/plugins\.js#pluginArgsMap/,
                ),
            },
        ],
    });
});

test.each([
    ["warn", "warning", 0],
    ["error", "error", 1],
])("reports an oxlint %s at its configured severity", (level, severity, code) => {
    const repo = fixture(
        {},
        {
            ".prettierignore": "**/*\n",
            ".oxlintrc.json": JSON.stringify({
                jsPlugins: [
                    {
                        name: "dusk",
                        specifier: fileURLToPath(
                            new URL("../oxlint-plugin/index.ts", import.meta.url),
                        ),
                    },
                ],
                rules: { "dusk/no-global-process-runtime": level },
            }),
            "example.ts": "Effect.runPromise(program);\n",
        },
    );
    const result = repo.run("--json");
    expect(result.code).toBe(code);
    expect(JSON.parse(result.output).diagnostics).toEqual(
        expect.arrayContaining([
            expect.objectContaining({
                tool: "oxlint",
                severity,
                rule: "dusk/no-global-process-runtime",
            }),
        ]),
    );
});

function bunOnlyBinDir() {
    const dir = mkdtempSync(join(tmpdir(), "sindri-bun-path-"));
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

test("runs sindri quality under Bun without node or pnpm on PATH", () => {
    const repo = fixture(
        {},
        {
            ".prettierignore":
                "knip.json\npackage.json\nsindri.config.ts\n.oxfmtrc.json\n.oxlintrc.json\n",
            ".oxfmtrc.json": '{ "printWidth": 320 }\n',
            ".oxlintrc.json": '{ "rules": { "eslint/no-debugger": "error" } }\n',
            "clean.ts": "export const ok = 1;\n",
        },
    );
    repo.env.PATH = bunOnlyBinDir();
    expect(spawnSync("node", ["-v"], { env: repo.env }).error).toMatchObject({
        code: "ENOENT",
    });
    expect(spawnSync("pnpm", ["-v"], { env: repo.env }).error).toMatchObject({
        code: "ENOENT",
    });

    const clean = repo.run("--json");
    expect(clean.code, clean.output).toBe(0);
    expect(JSON.parse(clean.output)).toMatchObject({
        diagnostics: [],
        commandViolations: [],
        toolFailures: [],
        checks: ["oxfmt", "oxlint", "knip", "sindri"],
    });

    repo.write(
        "clean.ts",
        'import "missing-bun-pkg";\ndebugger;\nconst  _bad=1;\n',
    );
    const failed = repo.run("--json");
    expect(failed.code, failed.output).toBe(1);
    const report = JSON.parse(failed.output);
    expect(report.toolFailures).toEqual([]);
    expect(report.diagnostics).toEqual(
        expect.arrayContaining([
            expect.objectContaining({ tool: "oxfmt", file: "clean.ts" }),
            expect.objectContaining({ tool: "oxlint", file: "clean.ts" }),
            expect.objectContaining({
                tool: "knip",
                rule: "unlisted",
                file: "clean.ts",
            }),
        ]),
    );
});

const checkout = ["/home", "example", "remnants", "code", "primary"].join("/");

test("checks only added lines and reads the index even after unstaged edits", () => {
    const old = `See ${checkout}/mimir/docs/ops-triage.md\n`;
    const repo = fixture({}, { "notes.txt": old });
    repo.write(
        "notes.txt",
        old + `--out ${checkout}/atrium/docs/09-development.md\n`,
    );
    repo.git("add", "notes.txt");
    repo.write("notes.txt", old + "--out docs/09-development.md\n");
    const staged = repo.run("--staged");
    expect(staged.code, staged.output).toBe(1);
    expect(staged.output).toContain("notes.txt:2 [sindri/local-path]");
    expect(staged.output).not.toContain(checkout);
    repo.git("add", "notes.txt");
    const fixed = repo.run("--staged");
    expect(fixed.code, fixed.output).toBe(0);
});

test("checks branch additions and untracked files with exact config exceptions", () => {
    const repo = fixture(
        { quality: { localPathExceptions: ["fixture.txt"] } },
        { ".prettierignore": "**/*\n" },
    );
    const leak = `${checkout}/tessera/docs/11-deployment.md\n`;
    repo.write("fixture.txt", leak);
    repo.write("new.txt", leak);
    const full = repo.run();
    expect(full.code, full.output).toBe(1);
    expect(full.output).toContain("new.txt:1 [sindri/local-path]");
    expect(full.output).not.toContain("fixture.txt:");
    repo.git("add", ".");
    repo.git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "docs",
    );
    expect(repo.run("--changed", "--base", "HEAD^").output).toContain(
        "new.txt:1 [sindri/local-path]",
    );
    repo.write("new.txt", "docs/11-deployment.md\n");
    const fixed = repo.run();
    expect(fixed.code, fixed.output).toBe(0);
});

test("commit-msg blocks local checkouts but allows portable examples", () => {
    const repo = fixture({}, {});
    const message = ".git/COMMIT_EDITMSG";
    for (const path of [
        checkout,
        ["/Users", "example", "work"].join("/"),
        ["~", "remnants", "code", "mimir"].join("/"),
    ]) {
        repo.write(message, `docs: fix links\n\nSee [docs](${path}/docs/x.md)\n`);
        const bad = repo.run("commit-msg", message);
        expect(bad.code, bad.output).toBe(1);
        expect(bad.output).toContain("repo-relative");
        expect(bad.output).not.toContain(path);
    }
    repo.write(
        message,
        "unctower ddfile voodoo Voyager docs/x.md packages/sindri/cli.ts\n/home/<user>/repo ~/.cache/tool https://example.com/home/a/b src/home/a/b\n",
    );
    const fixed = repo.run("commit-msg", message);
    expect(fixed.code, fixed.output).toBe(0);
});

function countedLintFixture() {
    return fixture(
        {
            quality: {
                commands: [
                    {
                        name: "never",
                        command: ["sindri-test-unavailable-executable"],
                    },
                ],
                exceptions: [
                    {
                        rule: "oxlint/eslint/no-debugger",
                        reason: "Old breakpoints",
                        files: {
                            "packages/lib/legacy.ts": 1,
                            "packages/lib/ignored.ts": 1,
                            "packages/lib/removed.ts": 1,
                            "packages/lib/notes.md": 1,
                            "packages/lib-extra/clean.ts": 1,
                        },
                    },
                    {
                        rule: "knip/exports",
                        reason: "Old export",
                        files: { "packages/lib/legacy.ts": 1 },
                    },
                ],
            },
        },
        {
            ".oxlintrc.json": JSON.stringify({
                ignorePatterns: ["packages/lib/ignored.ts"],
                rules: { "eslint/no-debugger": "error" },
            }),
            "knip.json": "{",
            "packages/lib/legacy.ts": "debugger;\n",
            "packages/lib/ignored.ts": "export {};\n",
            "packages/lib/notes.md": "Notes\n",
            "packages/lib-extra/clean.ts": "export {};\n",
            "packages/lib-extra/problem.ts": "debugger;\n",
        },
    );
}

test("counted lint checks only analyzed files and leaves the rest of quality asleep", () => {
    const repo = countedLintFixture();
    const pass = repo.run("lint", "packages/lib", "--json");
    expect(pass.code, pass.output).toBe(0);
    expect(JSON.parse(pass.output)).toMatchObject({
        checks: ["oxlint"],
        diagnostics: [],
        toolFailures: [],
    });
});

test("overlapping scopes charge each breakpoint once, including the untracked one", () => {
    const repo = countedLintFixture();
    repo.write("packages/lib/legacy.ts", "debugger;\ndebugger;\n");
    repo.write("packages/lib/new file.ts", "debugger;\n");
    const more = repo.run(
        "lint",
        "packages/lib",
        "packages/lib/legacy.ts",
        "--json",
    );
    expect(more.code, more.output).toBe(1);
    expect(JSON.parse(more.output).diagnostics).toMatchObject([
        { file: "packages/lib/legacy.ts", line: 2, rule: "eslint/no-debugger" },
        { file: "packages/lib/new file.ts", rule: "eslint/no-debugger" },
    ]);
});

test("removing the last breakpoint leaves the count with nowhere to hide", () => {
    const repo = countedLintFixture();
    repo.write("packages/lib/legacy.ts", "export {};\n");
    const stale = repo.run("lint", "packages/lib/legacy.ts", "--json");
    expect(stale.code, stale.output).toBe(1);
    expect(JSON.parse(stale.output).diagnostics).toMatchObject([
        {
            file: "packages/lib/legacy.ts",
            tool: "sindri",
            rule: "exception-count",
        },
    ]);
});

test("a broken lint config cannot retire debt", () => {
    const repo = countedLintFixture();
    repo.write(".oxlintrc.json", "{");
    const failed = repo.run("lint", "packages/lib", "--json");
    expect(failed.code, failed.output).toBe(2);
    expect(JSON.parse(failed.output)).toMatchObject({
        diagnostics: [],
        toolFailures: [{ tool: "oxlint" }],
    });
});

test.each(["oxlint", "sindri"])(
    "mounted DSP honors type-aware lint configured in %s in full and narrow runs",
    (owner) => {
        const repo = fixture(
            owner === "sindri"
                ? { quality: { oxlint: { typeAware: true } } }
                : {},
            {
                ".gitignore": "node_modules/\n",
                ".prettierignore": "**/*\n",
                ".oxlintrc.json": JSON.stringify({
                    options: {
                        typeAware: owner === "oxlint",
                        reportUnusedDisableDirectives: "error",
                    },
                    jsPlugins: [
                        { name: "dusk", specifier: "@dusk/sindri/oxlint-plugin" },
                    ],
                    rules: {
                        "typescript/no-floating-promises": "error",
                        "dusk/no-test-in-loop": "error",
                    },
                }),
                "tsconfig.json":
                    '{"compilerOptions":{"target":"ESNext","strict":true}}',
                "packages/lib/task.ts": "Promise.resolve(42);\n",
                "packages/dusk-shared/.oxlintrc.json": readFileSync(
                    join(import.meta.dirname, "../../../.oxlintrc.json"),
                    "utf8",
                ),
                "packages/dusk-shared/packages/sample/index.ts": "export {};\n",
            },
        );
        mkdirSync(join(repo.root, "node_modules/@dusk"), { recursive: true });
        symlinkSync(
            join(import.meta.dirname, ".."),
            join(repo.root, "node_modules/@dusk/sindri"),
            "dir",
        );
        symlinkSync(
            dirname(
                fileURLToPath(
                    import.meta.resolve("oxlint-tsgolint/package.json"),
                ),
            ),
            join(repo.root, "node_modules/oxlint-tsgolint"),
            "dir",
        );
        for (const flags of [[], ["lint", "packages/lib"]]) {
            const run = repo.run(...flags, "--json");
            expect(run.code, run.output).toBe(1);
            const report = JSON.parse(run.output);
            expect(report.toolFailures).toEqual([]);
            expect(report.diagnostics).toContainEqual(
                expect.objectContaining({
                    file: "packages/lib/task.ts",
                    rule: "typescript/no-floating-promises",
                }),
            );
        }
    },
);

test("the DSP gate still rejects unused disables without a root-only option in its mounted file", () => {
    const repo = fixture(
        { quality: { oxlint: { reportUnusedDisableDirectives: "error" } } },
        {
            ".oxlintrc.json": '{"rules":{"eslint/no-debugger":"error"}}',
            "packages/lib/clean.ts":
                "// oxlint-disable-next-line no-debugger -- The debugger already left.\nexport {};\n",
        },
    );
    const run = repo.run("lint", "packages/lib", "--json");
    expect(run.code, run.output).toBe(1);
    expect(JSON.parse(run.output).diagnostics).toMatchObject([
        {
            file: "packages/lib/clean.ts",
            tool: "oxlint",
            severity: "error",
            message: expect.stringMatching(/unused/i),
        },
    ]);
});

test.each([[], ["../outside"], ["/tmp"], ["--staged", "packages/lib"]])(
    "counted lint rejects missing or conflicting scope %j",
    (...flags) => {
        const repo = fixture({}, {});
        const run = repo.run("lint", ...flags, "--json");
        expect(run.code, run.output).toBe(2);
        expect(JSON.parse(run.output)).toMatchObject({
            error: { code: "USAGE_ERROR" },
        });
    },
);
