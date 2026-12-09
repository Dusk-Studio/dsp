import { execFileSync, spawn } from "node:child_process";
import {
    mkdir,
    mkdtemp,
    readFile,
    readdir,
    rm,
    symlink,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { readReport } from "@dusk/test-artifacts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";
import { afterEach, expect, it } from "vitest";

const directory = fileURLToPath(new URL(".", import.meta.url));
const vitestCli = fileURLToPath(
    import.meta.resolve("vitest/package.json"),
).replace("package.json", "vitest.mjs");
const playwrightCli = fileURLToPath(
    import.meta.resolve("@playwright/test/package.json"),
).replace("package.json", "cli.js");
const temporary: string[] = [];

afterEach(async () => {
    await Promise.all(
        temporary
            .splice(0)
            .map((root) => rm(root, { recursive: true, force: true })),
    );
});

async function fixture(kind: "unit" | "browser", files: Record<string, string>) {
    const root = await mkdtemp(join(tmpdir(), "dusk-reporters-"));
    temporary.push(root);
    await mkdir(join(root, "cases"));
    await symlink(
        join(directory, "node_modules"),
        join(root, "node_modules"),
        "dir",
    );
    for (const [file, contents] of Object.entries({
        "package.json": '{"type":"module"}',
        ".gitignore": "node_modules\n.reports\ntest-results\ncoverage\n",
        "mimir.json": JSON.stringify({
            project: "fixture",
            name: "Reporter fixture",
            groups:
                kind === "unit"
                    ? [{ name: "unit", kind }]
                    : [
                          { name: "browser", kind },
                          { name: "other-browser", kind },
                      ],
            modules: [{ id: "accounts", name: "Accounts", globs: ["cases/**"] }],
        }),
        ...files,
    }))
        await writeFile(join(root, file), contents);

    const git = (...args: string[]) =>
        execFileSync("git", args, {
            cwd: root,
            stdio: ["ignore", "pipe", "pipe"],
        });
    git("init", "-b", "main");
    git("add", ".");
    git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "--no-gpg-sign",
        "-m",
        "Reporter fixture",
    );
    return root;
}

function launch(
    root: string,
    cli: string,
    args: string[],
    env: Record<string, string> = {},
) {
    const child = spawn(process.execPath, [cli, ...args], {
        cwd: root,
        env: {
            ...process.env,
            GITHUB_REF: "",
            DUSK_RECORD: "0",
            ...env,
        },
        stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    const exited = new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
        output: string;
    }>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code, signal) => resolve({ code, signal, output }));
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 45_000);
    child.once("close", () => clearTimeout(timer));
    return { child, exited, logs: () => output };
}

async function read(root: string) {
    const folders = await readdir(join(root, ".reports"));
    expect(folders).toHaveLength(1);
    const reportDir = join(root, ".reports", folders[0]!);
    return {
        reportDir,
        ...(await Effect.runPromise(
            readReport(reportDir).pipe(Effect.provide(NodeServices.layer)),
        )),
    };
}

const vitestConfig = (coverage = "") => `
    import Reporter from ${JSON.stringify(join(directory, "vitest.ts"))};
    export default { test: {
        reporters: ["default", new Reporter({ suite: "unit" })],
        ${coverage}
    } };
`;
const pwConfig = `
    export default {
        reporter: [["list"], [${JSON.stringify(join(directory, "playwright.ts"))}]],
        projects: [
            { name: "browser", testMatch: "**/*.spec.ts" },
            { name: "other-browser", testMatch: "**/*.spec.ts" },
        ],
        workers: 1,
    };
`;
const journeyImport = `
    import { Effect } from "effect";
    import { actor, expect, test } from ${JSON.stringify(join(directory, "journey.ts"))};
`;

it("reports selected Vitest cases, retry attempts, collection errors and coverage", async () => {
    const root = await fixture("unit", {
        "vitest.config.mjs": vitestConfig(
            'coverage: { enabled: true, reportOnFailure: true, include: ["cases/value.js"], reporter: ["text"] },',
        ),
        "cases/value.js": "export const value = 2;",
        "cases/accounts.test.mjs": `
            import { describe, expect, test } from "vitest";
            import { value } from "./value.js";
            let tries = 0;
            test("", () => {});
            describe("Accounts", () => {
                test("", () => expect(value).toBe(2));
                test("rejects", () => expect(value, "account rejected").toBe(3));
                test.skip("archives", () => {});
                test("retries", { retry: 1 }, () => expect(++tries).toBe(2));
            });
        `,
        "cases/broken.test.mjs": "throw new Error('module did not load');",
        "outside.test.mjs": "throw new Error('file filter was ignored');",
    });
    const result = await launch(root, vitestCli, ["run", "cases/"], {
        GITHUB_SERVER_URL: "https://github.example",
        GITHUB_REPOSITORY: "dusk/fixture",
        GITHUB_REF: "refs/pull/42/merge",
    }).exited;
    expect(result.code, result.output).toBe(1);

    const { report, cases, reportDir } = await read(root);
    expect(report).toMatchObject({
        project: "fixture",
        projectName: "Reporter fixture",
        status: "failed",
        source: { pr: "https://github.example/dusk/fixture/pull/42" },
        scope: {
            kind: "unit",
            groups: ["unit"],
            files: expect.arrayContaining([
                "cases/accounts.test.mjs",
                "cases/broken.test.mjs",
            ]),
        },
        totals: { passed: 2, failed: 1, skipped: 1, flaky: 1 },
        errors: [expect.objectContaining({ message: "module did not load" })],
        modules: [{ id: "accounts", name: "Accounts" }],
    });
    expect(report.scope.files).toHaveLength(2);
    expect(report.scope.command).toContain("vitest.mjs run cases/");
    expect(
        cases
            .map(({ title, module, outcome }) => [
                title.join(" / "),
                module,
                outcome,
            ])
            .sort((a, b) => a.join().localeCompare(b.join())),
    ).toEqual([
        ["Accounts / archives", "accounts", "skipped"],
        ["Accounts / rejects", "accounts", "failed"],
        ["Accounts / retries", "accounts", "flaky"],
        ["Accounts", "accounts", "passed"],
        ["accounts.test.mjs", "accounts", "passed"],
    ]);
    const failure = cases.find(({ outcome }) => outcome === "failed");
    expect(failure?.error).toMatchObject({
        message: expect.stringContaining("account rejected"),
        stack: expect.stringContaining("cases/accounts.test.mjs:8:73"),
        location: { file: "cases/accounts.test.mjs", line: 8, column: 73 },
    });
    const retry = cases.find(({ outcome }) => outcome === "flaky");
    expect(retry).toMatchObject({
        attempt: 2,
        attempts: [{ attempt: 1, outcome: "failed" }],
    });
    expect(retry?.attempts[0]?.error).toMatchObject({
        message: expect.stringContaining("expected 1"),
        location: { file: "cases/accounts.test.mjs", line: 10, column: 69 },
    });
    expect(report.attachments).toHaveLength(1);
    const coverage = JSON.parse(
        await readFile(join(reportDir, report.attachments[0]!.path), "utf8"),
    );
    expect(coverage.total.lines.pct).toBe(100);
}, 50_000);

it("preserves supplied Vitest locations and ignores unsuitable frames", async () => {
    const root = await fixture("unit", {
        "vitest.config.mjs": vitestConfig(),
        "cases/location.test.ts": `
            import { test } from "vitest";
            import { fileURLToPath } from "node:url";
            const file = fileURLToPath(import.meta.url);
            test("supplied", () => {
                throw Object.assign(new Error("supplied"), {
                    location: { file: "cases/helper.ts", line: 2, column: 3 },
                });
            });
            test("unsuitable", () => {
                const error = new Error("unsuitable");
                error.stack = [
                    "Error: unsuitable",
                    "    at " + file.replace("/cases/", "/other/") + ":4:5",
                    "    at " + file + ":0:5",
                    "    at " + file + ":4:0",
                ].join("\\n");
                throw error;
            });
        `,
    });
    const result = await launch(root, vitestCli, ["run"]).exited;
    expect(result.code, result.output).toBe(1);
    const { cases } = await read(root);
    expect(cases).toHaveLength(2);
    expect(
        cases.find(({ title }) => title[0] === "supplied")?.error?.location,
    ).toEqual({ file: "cases/helper.ts", line: 2, column: 3 });
    const unsuitable = cases.find(
        ({ title }) => title[0] === "unsuitable",
    )?.error;
    expect(unsuitable?.message).toBe("unsuitable");
    expect(unsuitable?.location).toBeUndefined();
}, 50_000);

it("reports Playwright projects, a failed journey, and a passing retry", async () => {
    const root = await fixture("browser", {
        "playwright.config.mjs": pwConfig,
        "cases/accounts.spec.ts": `
            ${journeyImport}
            test("", () => {});
            test.describe("Accounts", () => {
                test("rejects", async ({ journey }, info) => {
                    test.skip(info.project.name === "other-browser");
                    await journey(Effect.gen(function* () {
                        const sender = yield* actor("Sender");
                        const receiver = yield* actor("Receiver");
                        yield* sender.step("opens the account", () => sender.setContent("<h1>Account</h1>"));
                        yield* receiver.step("checks the receipt", () =>
                            Effect.fail(new Error("receipt unavailable")));
                    }));
                });
                test("loses its worker", ({}, info) => {
                    test.skip(info.project.name === "other-browser");
                    process.exit(17);
                });
                test.describe("Retries", () => {
                    test.describe.configure({ retries: 1 });
                    test("retries", ({}, info) => {
                        test.skip(info.project.name === "other-browser");
                        expect(info.retry).toBe(1);
                    });
                });
            });
        `,
    });
    const result = await launch(root, playwrightCli, ["test", "accounts.spec.ts"])
        .exited;
    expect(result.code, result.output).toBe(1);

    const { report, cases, reportDir } = await read(root);
    expect(report).toMatchObject({
        status: "failed",
        planned: 8,
        scope: {
            kind: "browser",
            groups: ["browser", "other-browser"],
            files: ["cases/accounts.spec.ts"],
        },
        totals: { passed: 2, failed: 2, flaky: 1, skipped: 3 },
    });
    expect(report.errors.map(({ message }) => message)).toEqual([
        "Error: worker process exited unexpectedly (code=17, signal=null)",
    ]);
    const passed = cases.filter(({ outcome }) => outcome === "passed");
    expect(passed.map(({ title }) => title)).toEqual([
        ["accounts.spec.ts"],
        ["accounts.spec.ts"],
    ]);
    expect(
        passed
            .map(({ key }) => JSON.parse(key)[0] as string)
            .sort((a, b) => a.localeCompare(b)),
    ).toEqual(["browser", "other-browser"]);
    const failed = cases.find(
        ({ title, outcome }) =>
            title.at(-1) === "rejects" && outcome === "failed",
    )!;
    expect(failed).toMatchObject({
        title: ["Accounts", "rejects"],
        actors: ["Sender", "Receiver"],
        error: { message: expect.stringContaining("receipt unavailable") },
        attachments: expect.arrayContaining([
            expect.objectContaining({ kind: "screenshot", actor: "Sender" }),
            expect.objectContaining({ kind: "screenshot", actor: "Receiver" }),
            expect.objectContaining({ kind: "trace" }),
        ]),
    });
    expect(
        failed.steps?.map(({ actor, title, outcome }) => [actor, title, outcome]),
    ).toEqual([
        ["Sender", "opens the account", "passed"],
        ["Receiver", "checks the receipt", "failed"],
    ]);
    expect(failed.attachments).toHaveLength(3);
    for (const attachment of failed.attachments)
        expect(
            (await readFile(join(reportDir, attachment.path))).length,
        ).toBeGreaterThan(0);
    expect(cases.find(({ outcome }) => outcome === "flaky")).toMatchObject({
        title: ["Accounts", "Retries", "retries"],
        attempt: 2,
        attempts: [expect.objectContaining({ attempt: 1, outcome: "failed" })],
    });
}, 50_000);

it("notifies the fixture before an actor context opens its first page", async () => {
    const root = await fixture("browser", {
        "playwright.config.mjs": pwConfig,
        "cases/context.spec.ts": `
            ${journeyImport}
            const observed = [];
            const observedPages = [];
            const observedTest = test.extend({
                journeyContextCreated: async ({}, use) => {
                    await use((context) => {
                        expect(context.pages()).toHaveLength(0);
                        observed.push(context);
                        context.on("page", (page) => observedPages.push(page));
                    });
                },
            });
            observedTest("observes each new actor context", async ({ journey }) => {
                await journey(Effect.gen(function* () {
                    const sender = yield* actor("Sender");
                    expect(observed).toEqual([sender.page.context()]);
                    expect(observedPages).toEqual([sender.page]);
                    expect(yield* actor("Sender")).toBe(sender);
                    const receiver = yield* actor("Receiver");
                    expect(observed).toEqual([sender.page.context(), receiver.page.context()]);
                    expect(observedPages).toEqual([sender.page, receiver.page]);
                }));
            });
        `,
    });
    const result = await launch(root, playwrightCli, [
        "test",
        "--project",
        "browser",
    ]).exited;
    expect(result.code, result.output).toBe(0);
    expect((await read(root)).report.totals).toMatchObject({ passed: 1 });
}, 50_000);

it("records a timed clip for each actor with DUSK_RECORD=1", async () => {
    const root = await fixture("browser", {
        "playwright.config.mjs": pwConfig,
        "cases/recording.spec.ts": `
            ${journeyImport}
            test("walks through the account", async ({ journey }) =>
                journey(Effect.gen(function* () {
                    const sender = yield* actor("Sender");
                    const receiver = yield* sender.newPage("Receiver");
                    yield* sender.step("sees the account", () => sender.setContent("<h1>Account</h1>"));
                    yield* receiver.step("checks the receipt", () =>
                        Effect.andThen(
                            receiver.setContent("<h1>Receipt unavailable</h1>"),
                            Effect.fail(new Error("receipt unavailable")),
                        ));
                })));
        `,
    });
    const result = await launch(
        root,
        playwrightCli,
        ["test", "--project", "browser"],
        { DUSK_RECORD: "1" },
    ).exited;
    const {
        report,
        cases: [item],
        reportDir,
    } = await read(root);
    expect(result.code, result.output).toBe(1);
    expect(report).toMatchObject({
        status: "failed",
        planned: 1,
        scope: {
            kind: "recording",
            groups: ["browser"],
            files: ["cases/recording.spec.ts"],
        },
    });
    expect(item).toMatchObject({
        error: { message: expect.stringContaining("receipt unavailable") },
        steps: [{ outcome: "passed" }, { outcome: "failed" }],
    });
    const clips = item!.attachments.filter(
        (attachment) => attachment.kind === "clip",
    );
    expect(
        clips.map(({ actor }) => actor).sort((a, b) => a.localeCompare(b)),
    ).toEqual(["Receiver", "Sender"]);
    for (const attachment of clips) {
        const step = item!.steps!.find(
            ({ actor }) => actor === attachment.actor,
        )!;
        expect(Date.parse(attachment.startedAt)).toBeGreaterThanOrEqual(
            Date.parse(report.startedAt),
        );
        expect(Date.parse(attachment.startedAt)).toBeLessThanOrEqual(
            Date.parse(step.startedAt),
        );
        expect(step.durationMs).toBeGreaterThanOrEqual(750);
        const clip = await readFile(join(reportDir, attachment.path));
        expect(clip.subarray(0, 4)).toEqual(
            Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
        );
    }
}, 50_000);

it("closes a live report when the runner receives SIGTERM", async () => {
    const root = await fixture("unit", {
        "vitest.config.mjs": vitestConfig(),
        "cases/interrupt.test.mjs": `
            import { test } from "vitest";
            test("finishes", () => {});
            test("waits", () => new Promise(() => {}), 30_000);
        `,
    });
    const run = launch(root, vitestCli, ["run"]);
    try {
        let status: string | undefined;
        for (let attempt = 0; attempt < 100; attempt++) {
            const snapshot = await read(root).catch(() => undefined);
            if (snapshot?.cases.length) {
                status = snapshot.report.status;
                break;
            }
            await delay(50);
        }
        expect(status, run.logs()).toBe("running");
        run.child.kill("SIGTERM");
        await run.exited;
        const { report, reportDir } = await read(root);
        expect(report).toMatchObject({
            status: "interrupted",
            endedAt: expect.any(String),
            totals: { passed: 1 },
        });
        expect(await readdir(reportDir)).not.toContain(".lock");
    } finally {
        if (run.child.exitCode === null && run.child.signalCode === null)
            run.child.kill("SIGKILL");
    }
}, 50_000);
