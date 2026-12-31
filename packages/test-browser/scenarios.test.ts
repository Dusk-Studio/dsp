import { buildProof, readSide } from "@dusk/test-browser/scenarios";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import { Config, Effect, FileSystem, Path, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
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

    it.each([
        {
            base: ["Cart", "Checkout > Guest"],
            head: ["Cart", "Checkout", "Guest"],
        },
        { base: ["Cart", "token=secret-a"], head: ["Cart", "token=secret-b"] },
    ])("rejects distinct paths with the same display title", ({ base, head }) => {
        const proof = buildProof(
            readSide(
                "a",
                "base",
                report({ titlePath: base, attempts: [failure] }),
                1,
            ),
            readSide(
                "b",
                "head",
                report({ titlePath: head, attempts: [pass] }),
                0,
            ),
        );
        expect(proof.exitCode).toBe(3);
        expect(JSON.stringify(proof)).not.toContain("secret");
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

effectIt.live(
    "runs the committed head scenario in detached checkouts and leaves local edits alone",
    () =>
        Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const { join } = yield* Path.Path;
            const cwd = yield* fs.makeTempDirectoryScoped({
                prefix: "dsp-proof-",
            });
            // A version manager in PATH can try to install Bun again after HOME changes.
            const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
            const bun = yield* spawner.string(
                ChildProcess.make("bun", ["-p", "process.execPath"]),
            );
            yield* fs.symlink(bun.trim(), join(cwd, "bun"));
            const env = {
                PATH: `${cwd}:${yield* Config.String("PATH")}`,
                HOME: cwd,
            };
            const command = Effect.fn("fixture.command")(function* (
                file: string,
                args: string[],
            ) {
                const child = yield* ChildProcess.make(file, args, {
                    cwd,
                    env,
                    stdin: "ignore",
                });
                return yield* Effect.all(
                    {
                        status: child.exitCode,
                        stdout: child.stdout.pipe(
                            Stream.decodeText(),
                            Stream.mkString,
                        ),
                        stderr: child.stderr.pipe(
                            Stream.decodeText(),
                            Stream.mkString,
                        ),
                    },
                    { concurrency: "unbounded" },
                );
            });
            const git = Effect.fn("fixture.git")(function* (...args: string[]) {
                const result = yield* command("git", args);
                expect(result.status, result.stderr).toBe(0);
                return result.stdout.trim();
            });
            yield* git("init", "--quiet");
            yield* git("config", "user.name", "Test");
            yield* git("config", "user.email", "test@example.test");
            const app = join(cwd, "app.mjs");
            const scenario = "cart total.mjs";
            yield* fs.writeFileString(
                app,
                "export const total = prices => prices[0]",
            );
            yield* git("add", "app.mjs");
            yield* git("commit", "-qm", "base");
            const base = yield* git("rev-parse", "HEAD");

            yield* fs.writeFileString(
                app,
                "export const total = prices => prices.reduce((a, b) => a + b, 0)",
            );
            yield* fs.writeFileString(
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
            yield* git("add", "app.mjs", scenario);
            yield* git("commit", "-qm", "head");
            const head = yield* git("rev-parse", "HEAD");
            yield* fs.writeFileString(
                join(cwd, scenario),
                "throw new Error('Uncommitted scenario')",
            );
            yield* fs.writeFileString(app, "local edit");

            const invoke = (run: string, revision = "HEAD", prior = base) =>
                command(join(import.meta.dirname, "prove-scenario.ts"), [
                    "--base",
                    prior,
                    "--head",
                    revision,
                    "--setup",
                    "touch prepared",
                    "--run",
                    run,
                    scenario,
                ]);
            const runner = 'bun "$DSP_SCENARIO_FILE"';
            const proven = yield* invoke(runner);
            expect(proven.status, proven.stderr).toBe(0);
            expect(JSON.parse(proven.stdout)).toMatchObject({
                exitCode: 0,
                base: { sha: base, status: "failed" },
                head: { sha: head, status: "passed" },
            });
            const output = join(cwd, ".artifacts/scenarios");
            const [proofDir = ""] = yield* fs.readDirectory(output);
            expect(
                yield* fs.readFileString(join(output, proofDir, "proof.json")),
            ).toBe(proven.stdout);
            expect(
                yield* fs.readFileString(join(output, proofDir, "proof.md")),
            ).toContain("Proven.");
            expect((yield* invoke("exit 0")).status).toBe(2);
            expect((yield* invoke(runner, head, head)).status).toBe(1);
            expect((yield* invoke(`${runner}; exit 2`)).status).toBe(3);
            expect((yield* invoke(runner, "missing-revision")).status).toBe(2);
            expect(
                (yield* git("worktree", "list", "--porcelain")).match(
                    /^worktree /gm,
                ),
            ).toHaveLength(1);
            expect(yield* fs.readFileString(app)).toBe("local edit");
        }).pipe(Effect.provide(NodeServices.layer)),
);
