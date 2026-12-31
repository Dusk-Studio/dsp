import { execFileSync, spawnSync } from "node:child_process";
import {
    mkdtempDisposableSync,
    readFileSync,
    readdirSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildProof, readSide } from "@dusk/test-browser/scenarios";
import { describe, expect, it } from "vitest";

const pass = { status: "passed", steps: [] };
const failure = {
    status: "failed",
    error: {
        code: "ASSERTION_FAILED",
        message: "expected 9 | received 6\n/pair#token=secret",
    },
    steps: [{ api: "app.open", label: "/pair#token=secret", status: "passed" }],
};
const locator = {
    ...failure,
    error: { code: "LOCATOR_NOT_FOUND", message: "Missing submit button" },
};
const selection = (attempt: unknown, title = "Add items") => ({
    titlePath: ["Cart", title],
    attempts: [attempt],
});
const report = (...results: unknown[]) => ({ run: { results } });
const ran = (attempt: unknown) =>
    report({ titlePath: ["Ignored"], attempts: [] }, selection(attempt));

describe("scenario verdicts", () => {
    it.each([
        ["proves the fixed assertion", ran(failure), 1, ran(pass), 0, 0],
        ["rejects a bug that never showed up", ran(pass), 0, ran(pass), 0, 1],
        ["flags a regression", ran(pass), 0, ran(failure), 1, 1],
        ["rejects an unfixed bug", ran(failure), 1, ran(failure), 1, 1],
        ["rejects a missing report", undefined, 2, ran(pass), 0, 2],
        ["rejects malformed attempts", ran({}), 1, ran(pass), 0, 2],
        ["rejects empty selection", report(), 0, ran(pass), 0, 2],
        [
            "rejects a skip dressed as success",
            ran(failure),
            1,
            ran({ ...pass, status: "skipped" }),
            0,
            2,
        ],
        [
            "rejects two tests sharing one verdict",
            ran(failure),
            1,
            report(selection(pass), selection(failure)),
            1,
            2,
        ],
        [
            "rejects different tests",
            ran(failure),
            1,
            report(selection(pass, "Remove items")),
            0,
            3,
        ],
        [
            "rejects a head that only passes on retry",
            ran(failure),
            1,
            report({ ...selection(pass), attempts: [failure, pass] }),
            0,
            2,
        ],
        ["rejects missing controls on base", ran(locator), 1, ran(pass), 0, 3],
        ["rejects missing controls on head", ran(failure), 1, ran(locator), 1, 3],
        [
            "rejects a failed step in a passing test",
            ran(failure),
            1,
            ran({ ...pass, steps: [{ api: "expect", status: "failed" }] }),
            0,
            3,
        ],
        [
            "rejects a passing runner with a failed test",
            ran(failure),
            0,
            ran(pass),
            0,
            3,
        ],
        [
            "rejects a crashing runner with a passing test",
            ran(failure),
            1,
            ran(pass),
            null,
            3,
        ],
        [
            "rejects contradictory assertion status",
            ran({ ...failure, status: "passed" }),
            1,
            ran(pass),
            0,
            3,
        ],
        [
            "rejects an error on a passing head",
            ran(failure),
            1,
            ran({ ...failure, status: "passed" }),
            0,
            3,
        ],
    ])("%s", (_name, base, baseExit, head, headExit, code) => {
        const proof = buildProof(
            readSide("aaaaaaaaaaaa", "base", base, baseExit),
            readSide("bbbbbbbbbbbb", "head", head, headExit),
        );
        expect(proof.exitCode).toBe(code);
    });

    it("pairs captures by name and keeps tokens out of the proof", () => {
        const screenshot = (path: string) => ({ kind: "screenshot", path });
        const video = { kind: "video", path: "video.webm" };
        const before = readSide(
            "aaaaaaaaaaaa",
            "base",
            report({
                titlePath: ["Cart", "Add items"],
                attempts: [
                    {
                        ...failure,
                        artifacts: [
                            screenshot("001-cart-total.png"),
                            screenshot("../outside.png"),
                            video,
                        ],
                    },
                ],
            }),
            1,
        );
        const after = readSide(
            "bbbbbbbbbbbb",
            "head",
            ran({
                ...pass,
                artifacts: [
                    screenshot("001-start.png"),
                    screenshot("002-cart-total.png"),
                    screenshot("003-cart-total.png"),
                    video,
                ],
            }),
            0,
        );
        const proof = buildProof(
            before,
            after,
            (path) => `https://files.example/${path}`,
        );
        expect(proof.exitCode).toBe(0);
        expect(proof.markdown).toContain(
            "| Base `aaaaaaaaaa` | Head `bbbbbbbbbb` |",
        );
        expect(proof.markdown).toContain("expected 9 \\| received 6<br>");
        expect(proof.markdown).toContain(
            "| cart total | ![Base cart total](<https://files.example/base/001-cart-total.png>) | ![Head cart total](<https://files.example/head/002-cart-total.png>) |",
        );
        expect(proof.markdown).toContain(
            "| cart total |  | ![Head cart total](<https://files.example/head/003-cart-total.png>) |",
        );
        expect(proof.markdown).toContain(
            "| Recording | [Video 1](<https://files.example/base/video.webm>) | [Video 1](<https://files.example/head/video.webm>) |",
        );
        expect(proof.videos).toEqual(["base/video.webm", "head/video.webm"]);
        expect(JSON.stringify(proof)).not.toMatch(/secret|outside/);
    });
});

it("runs the committed head scenario in detached checkouts and leaves local edits alone", () => {
    using repo = mkdtempDisposableSync(join(tmpdir(), "dsp-proof-"));
    const cwd = repo.path;
    const bun = execFileSync("bun", ["-p", "process.execPath"], {
        encoding: "utf8",
    }).trim();
    symlinkSync(bun, join(cwd, "bun"));
    const env = { PATH: `${cwd}:${process.env.PATH}`, HOME: cwd };
    const git = (...args: string[]) =>
        execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
    git("init", "--quiet");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.test");
    const app = join(cwd, "app.mjs");
    const scenario = "cart total.mjs";
    writeFileSync(app, "export const total = prices => prices[0]");
    git("add", "app.mjs");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");

    writeFileSync(
        app,
        "export const total = prices => prices.reduce((a, b) => a + b, 0)",
    );
    writeFileSync(
        join(cwd, scenario),
        `
import assert, { AssertionError } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const app = process.env.DSP_SCENARIO_APP_DIR;
for (const cwd of [app, process.cwd()]) {
    assert.equal(execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, encoding: "utf8" }).trim(), "HEAD");
    assert.ok(existsSync(join(cwd, "prepared")));
}
const { total } = await import(join(app, "app.mjs"));
const attempt = { status: "passed", steps: [] };
try {
    assert.equal(total([6, 3]), 9);
} catch (error) {
    if (!(error instanceof AssertionError)) throw error;
    attempt.error = { code: "ASSERTION_FAILED", message: error.message };
    attempt.status = "failed";
    process.exitCode = 1;
}
const results = [{ titlePath: ["Cart total"], attempts: [attempt] }];
writeFileSync(join(process.env.DSP_SCENARIO_OUTPUT, "report.json"), JSON.stringify({ run: { results } }));
`,
    );
    git("add", "app.mjs", scenario);
    git("commit", "-qm", "head");
    const head = git("rev-parse", "HEAD");
    writeFileSync(join(cwd, scenario), "throw new Error('Uncommitted scenario')");
    writeFileSync(app, "local edit");

    const invoke = (run: string, revision = "HEAD", prior = base) =>
        spawnSync(
            join(import.meta.dirname, "prove-scenario.ts"),
            [
                "--base",
                prior,
                "--head",
                revision,
                "--setup",
                "touch prepared",
                "--run",
                run,
                scenario,
            ],
            { cwd, env, encoding: "utf8" },
        );
    const runner = 'bun "$DSP_SCENARIO_FILE"';
    const proven = invoke(runner);
    expect(proven.status, proven.stderr).toBe(0);
    expect(JSON.parse(proven.stdout)).toMatchObject({
        exitCode: 0,
        base: { sha: base, status: "failed" },
        head: { sha: head, status: "passed" },
    });
    const output = join(cwd, ".artifacts/scenarios");
    const [proofDir = ""] = readdirSync(output);
    expect(readFileSync(join(output, proofDir, "proof.json"), "utf8")).toBe(
        proven.stdout,
    );
    expect(readFileSync(join(output, proofDir, "proof.md"), "utf8")).toContain(
        "Proven.",
    );
    expect(invoke("exit 0").status).toBe(2);
    expect(invoke(runner, head, head).status).toBe(1);
    expect(invoke(`${runner}; exit 2`).status).toBe(3);
    expect(invoke(runner, "missing-revision").status).toBe(2);
    expect(
        git("worktree", "list", "--porcelain").match(/^worktree /gm),
    ).toHaveLength(1);
    expect(readFileSync(app, "utf8")).toBe("local edit");
});
