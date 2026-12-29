import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
    pushEnvelope,
    pushReport,
    pushSindriResults,
    report,
    reportPush,
    sindriResultsPush,
    type PushSnapshot,
} from "@dusk/test-artifacts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem, Path, Schema } from "effect";
import { afterEach, expect, it, vi } from "vitest";

const destination = { url: "https://mimir.example.test/", apiKey: "fixture-key" };
const ci = {
    repository: "Dusk-Studio/dsp",
    runId: 12345,
    attempt: 2,
    jobId: 67890,
};
const metadata = {
    schemaVersion: 1,
    project: "fixture",
    projectName: "Fixture",
    id: "20261201-101500-unit-a1b2",
    startedAt: "2026-12-01T10:15:00Z",
    endedAt: null,
    status: "running",
    source: { sha: "abc", branch: "main", dirty: false, subject: "", author: "" },
    scope: { kind: "unit", groups: [], files: [], command: "pnpm test:unit" },
    modules: [],
    errors: [],
    attachments: [{ kind: "coverage", path: "attachments/coverage.json" }],
    totals: { passed: 0, failed: 0, flaky: 0, skipped: 0 },
} satisfies typeof report.Encoded;

afterEach(() => vi.unstubAllGlobals());

it("follows a report to closure and retries a transient attachment confirmation before advancing", async () => {
    const snapshots: PushSnapshot[] = [];
    const storageUrl = "https://storage.example.test/signed";
    const upload = {
        id: "a".repeat(64),
        path: "attachments/coverage.json",
        contentType: "application/json",
        url: storageUrl,
    };
    const seen: string[] = [];
    const run = Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped();
        const reportPath = path.join(directory, "report.json");
        yield* fs.makeDirectory(path.join(directory, "attachments"));
        yield* fs.writeFileString(path.join(directory, upload.path), "coverage");
        const item = {
            key: "nul-example",
            title: ["rejects a\0"],
            file: "example.test.ts",
            module: "fixture",
            attempt: 1,
            outcome: "passed",
            durationMs: 1,
            attachments: [],
        };
        yield* fs.writeFileString(
            path.join(directory, "cases.jsonl"),
            `${JSON.stringify(item)}\n`,
        );
        yield* fs.writeFileString(
            path.join(directory, ".lock"),
            String(process.pid),
        );
        yield* fs.writeFileString(reportPath, JSON.stringify(metadata));

        vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
            const request = new Request(url, init);
            seen.push(request.method + " " + request.url);
            expect(request.redirect).toBe("error");
            if (url === storageUrl) {
                expect(request.headers.has("x-api-key")).toBe(false);
                expect(request.headers.get("content-type")).toBe(
                    upload.contentType,
                );
                expect(await request.text()).toBe("coverage");
                return new Response(null, { status: 200 });
            }
            expect(request.headers.get("x-api-key")).toBe(destination.apiKey);
            const body: unknown = await request.json();
            if (url.endsWith("/stored")) {
                expect(body).toEqual({ id: upload.id });
                return seen.length === 3
                    ? Response.json(
                          { error: "Could not check the uploaded attachment" },
                          { status: 503 },
                      )
                    : new Response(null, { status: 204 });
            }
            const input = Schema.decodeUnknownSync(reportPush)(body);
            expect(input.report.id).toBe(metadata.id);
            expect(input.report.status).toBe(
                seen.length === 1 ? "running" : "passed",
            );
            expect(input.cases[0]).toMatchObject({
                key: item.key,
                title: ["rejects a\\0"],
            });
            expect(input.ci).toEqual(ci);
            return Response.json({
                attachments: input.report.status === "running" ? [upload] : [],
            });
        });

        return yield* pushReport(destination, {
            directory,
            ci,
            follow: true,
            onSnapshot(snapshot) {
                snapshots.push(snapshot);
                if (snapshot.status === "running") {
                    writeFileSync(
                        reportPath,
                        JSON.stringify({
                            ...metadata,
                            status: "passed",
                            endedAt: "2026-12-01T10:15:01Z",
                        }),
                    );
                }
            },
        });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

    const result = await Effect.runPromise(run);
    expect(seen).toEqual([
        "POST https://mimir.example.test/api/reports",
        "PUT https://storage.example.test/signed",
        "POST https://mimir.example.test/api/reports/attachments/stored",
        "POST https://mimir.example.test/api/reports/attachments/stored",
        "POST https://mimir.example.test/api/reports",
    ]);
    expect(snapshots[0]?.pendingAttachments).toEqual([]);
    expect(result).toEqual({
        status: "passed",
        caseCount: 1,
        link: "https://mimir.example.test/p/fixture/r/20261201-101500-unit-a1b2",
        pendingAttachments: [],
    });
}, 10_000);

it("leaves traversal and symlink escapes pending without uploading either file", async () => {
    const run = Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped();
        yield* fs.makeDirectory(path.join(directory, "attachments"));
        yield* fs.writeFileString(
            path.join(directory, "report.json"),
            JSON.stringify(metadata),
        );
        yield* fs.writeFileString(path.join(directory, "cases.jsonl"), "");
        yield* fs.symlink(
            "../report.json",
            path.join(directory, "attachments", "link.json"),
        );

        const paths = ["attachments/../report.json", "attachments/link.json"];
        const send = vi.fn(async (_url: string, init: RequestInit) => {
            const body: unknown = await new Request(destination.url, init).json();
            expect(Schema.decodeUnknownSync(reportPush)(body).ci).toBeUndefined();
            return Response.json({
                attachments: paths.map((path) => ({
                    id: "a".repeat(64),
                    path,
                    contentType: "application/json",
                    url: "https://storage.example.test/signed",
                })),
            });
        });
        vi.stubGlobal("fetch", send);
        const result = yield* Effect.result(
            pushReport(destination, { directory }),
        );
        expect(result).toMatchObject({
            _tag: "Failure",
            failure: {
                message: expect.stringContaining("2 pending attachment(s)"),
            },
        });
        if (result._tag === "Failure") {
            for (const path of paths)
                expect(result.failure.message).toContain(path);
        }
        expect(send).toHaveBeenCalledTimes(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

    await Effect.runPromise(run);
});

const sindriMetadata = {
    submissionId: "a11b824b-4210-4030-8797-be879d069243",
    project: "fixture",
    name: "Fixture",
    sha: "abc",
    branch: "main",
    modules: [{ id: "shop", name: "Shop", globs: ["src/shop/**"] }],
};
const sindriReport = {
    diagnostics: [
        {
            tool: "typecheck",
            rule: "TS2322",
            severity: "warning",
            file: "src/shop/item.ts",
            line: 4,
            column: 7,
            message: "Type is wrong",
        },
    ],
    commandViolations: [
        { name: "typecheck", code: 2, output: "Remaining output" },
    ],
    toolFailures: [{ tool: "knip", message: "Broken config" }],
    exceptionCount: 1,
    checks: ["typecheck", "typecheck", "knip"],
};
const sindriError = {
    error: {
        code: "CONFIG_ERROR",
        message: "Invalid config",
        file: "sindri.config.ts",
        path: "quality",
    },
};

it("sends both Sindri result shapes and retains the caller's ID and CI metadata on replay", async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        expect(url).toBe("https://mimir.example.test/api/sindri-results");
        const request = new Request(url, init);
        expect(request.headers.get("x-api-key")).toBe(destination.apiKey);
        bodies.push(await request.json());
        return new Response(null, { status: 204 });
    });
    const runner = {
        repository: "Dusk-Studio/DSP",
        runId: ci.runId,
        attempt: ci.attempt,
        runnerName: "runner",
        dspPin: "abc",
    };
    const input = { ...sindriMetadata, results: sindriReport, ci: runner };
    await Effect.runPromise(pushSindriResults(destination, input));
    await Effect.runPromise(pushSindriResults(destination, input));
    const local = { ...sindriMetadata, results: sindriError };
    await Effect.runPromise(pushSindriResults(destination, local));
    expect(bodies).toEqual([
        { ...input, contract: 1 },
        { ...input, contract: 1 },
        { ...local, contract: 1 },
    ]);
});

it("pushes timings and findings for distinct Sindri checks across retries and reordering", async () => {
    const root = mkdtempSync(join(tmpdir(), "sindri-push-test-"));
    const cli = fileURLToPath(new URL("../sindri/cli.ts", import.meta.url));
    const git = spawnSync("git", ["init", "--quiet"], { cwd: root });
    const output = join(root, ".git", "sindri.json");
    const command = (file: string, code: number) => ({
        name: "oxlint",
        format: "tsc",
        command: [
            "node",
            "-e",
            `require('node:fs').writeFileSync('.git/${file}.time', new Date().toISOString());
console.log('${file}(1,2): error TS2322: Wrong type');
console.error('Raw failure ${code}'); process.exit(${code})`,
        ],
    });
    const first = command("z.ts", 2);
    const second = command("a.ts", 3);
    const broken = {
        name: "oxlint",
        command: ["sindri-push-test-unavailable-executable"],
    };
    const clean = {
        name: "oxlint",
        command: ["node", "-e", ""],
    };
    try {
        expect(git.status, git.stderr?.toString()).toBe(0);
        const files = {
            "package.json": '{"name":"fixture","type":"module"}\n',
            "knip.json":
                '{"entry":["**/*.ts"],"project":["**/*.ts"],"typescript":false}\n',
            "a.ts": "export {};\n",
            "z.ts": "debugger;\n",
            ".oxlintrc.json": '{"rules":{"eslint/no-debugger":"error"}}\n',
        };
        for (const [file, contents] of Object.entries(files))
            writeFileSync(join(root, file), contents);

        const evaluate = (commands: object[]) => {
            writeFileSync(
                join(root, "sindri.config.ts"),
                `export default ${JSON.stringify({ project: { name: "fixture" }, quality: { commands } }, null, 2)};\n`,
            );
            const args = ["quality", "--json-file", output];
            const result = spawnSync("bun", [cli, ...args], {
                cwd: root,
                encoding: "utf8",
                timeout: 10_000,
            });
            expect(result.error).toBeUndefined();
            expect(result.status, result.stdout + result.stderr).toBe(2);
            const results: unknown = JSON.parse(readFileSync(output, "utf8"));
            return results;
        };
        const results = evaluate([first, second, broken, clean, clean]);
        const commandTime = (file: string) =>
            readFileSync(join(root, ".git", `${file}.time`), "utf8");
        const firstTime = commandTime("z.ts");
        const secondTime = commandTime("a.ts");
        const input = { ...sindriMetadata, results };
        const bodies: unknown[] = [];
        vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
            bodies.push(await new Request(url, init).json());
            return new Response(null, { status: 204 });
        });
        await Effect.runPromise(pushSindriResults(destination, input));
        await Effect.runPromise(pushSindriResults(destination, input));
        expect(bodies).toEqual([
            { ...input, contract: 1 },
            { ...input, contract: 1 },
        ]);
        const decode = Schema.decodeUnknownSync(sindriResultsPush.fields.results);
        const report = decode(results);
        const repeatedReport = decode(
            evaluate([second, clean, clean, broken, first]),
        );
        if ("error" in report) throw new Error(report.error.message);
        if ("error" in repeatedReport)
            throw new Error(repeatedReport.error.message);
        expect(repeatedReport.diagnostics).toEqual(report.diagnostics);
        expect(repeatedReport.toolFailures).toEqual(report.toolFailures);
        expect(repeatedReport.commandViolations).toEqual(
            [...report.commandViolations].reverse(),
        );
        const checks = report.checkRuns ?? [];
        expect(checks.map(({ name }) => name)).toEqual(report.checks);
        expect(new Set(checks.map(({ checkKey }) => checkKey)).size).toBe(9);
        const identity = ({ checkKey, name }: (typeof checks)[number]) => ({
            checkKey,
            name,
        });
        expect(repeatedReport.checkRuns?.map(identity)).toHaveLength(
            checks.length,
        );
        expect(repeatedReport.checkRuns?.map(identity)).toEqual(
            expect.arrayContaining(checks.map(identity)),
        );
        for (const { startedAt, finishedAt } of [
            ...checks,
            ...(repeatedReport.checkRuns ?? []),
        ]) {
            expect(Date.parse(startedAt ?? "")).toBeLessThanOrEqual(
                Date.parse(finishedAt ?? ""),
            );
        }
        const [lint, firstCheck, secondCheck, brokenCheck] = checks.filter(
            ({ name }) => name === "oxlint",
        );
        if (!lint || !firstCheck || !secondCheck || !brokenCheck)
            throw new Error("Missing check in the inventory");
        for (const [check, time] of [
            [firstCheck, firstTime],
            [secondCheck, secondTime],
        ] as const) {
            expect(Date.parse(check.startedAt ?? "")).toBeLessThanOrEqual(
                Date.parse(time),
            );
            expect(Date.parse(check.finishedAt ?? "")).toBeGreaterThanOrEqual(
                Date.parse(time),
            );
        }
        const diagnostics = report.diagnostics
            .filter(({ tool }) => tool === "oxlint")
            .map(({ file, rule, checkKey }) => [file, rule, checkKey]);
        expect(diagnostics).toHaveLength(3);
        expect(diagnostics).toEqual(
            expect.arrayContaining([
                ["a.ts", "TS2322", secondCheck.checkKey],
                ["z.ts", "TS2322", firstCheck.checkKey],
                ["z.ts", "eslint/no-debugger", lint.checkKey],
            ]),
        );
        expect(report.commandViolations).toEqual([
            {
                name: "oxlint",
                code: 2,
                output: "Raw failure 2",
                checkKey: firstCheck.checkKey,
            },
            {
                name: "oxlint",
                code: 3,
                output: "Raw failure 3",
                checkKey: secondCheck.checkKey,
            },
        ]);
        expect(report.toolFailures).toEqual([
            {
                tool: "oxlint",
                message: "Cannot start sindri-push-test-unavailable-executable",
                checkKey: brokenCheck.checkKey,
            },
        ]);
    } finally {
        rmSync(root, { force: true, recursive: true });
    }
}, 20_000);

it("rejects duplicate check keys and findings with missing or unrelated keys", () => {
    const schema = sindriResultsPush.fields.results;
    const check = { name: "typecheck", checkKey: "command:one" };
    const diagnostic = sindriReport.diagnostics[0];
    const report = { ...sindriReport, commandViolations: [], toolFailures: [] };
    const keyedReport = {
        ...report,
        checkRuns: [check],
        diagnostics: [{ ...diagnostic, checkKey: check.checkKey }],
    };
    expect(Schema.is(schema)(keyedReport)).toBe(true);
    const unknownTiming = {
        ...keyedReport,
        checkRuns: [{ ...check, startedAt: null, finishedAt: null }],
    };
    expect(Schema.decodeUnknownSync(schema)(unknownTiming)).toEqual(
        unknownTiming,
    );
    for (const results of [
        { ...keyedReport, checkRuns: [check, check] },
        { ...report, checkRuns: [check] },
        {
            ...report,
            checkRuns: [check],
            diagnostics: [{ ...diagnostic, checkKey: "command:two" }],
        },
        {
            ...report,
            checkRuns: [check],
            diagnostics: [
                { ...diagnostic, checkKey: check.checkKey, tool: "knip" },
            ],
        },
        { ...report, diagnostics: [{ ...diagnostic, checkKey: check.checkKey }] },
    ]) {
        expect(Schema.is(schema)(results)).toBe(false);
    }
});

it("rejects malformed CI metadata before sending and reports Mimir response errors", async () => {
    const send = vi.fn(async () =>
        Response.json({ error: "Update the DSP pin" }, { status: 400 }),
    );
    vi.stubGlobal("fetch", send);
    const input = { ...sindriMetadata, results: sindriReport };
    await expect(
        Effect.runPromise(
            pushSindriResults(destination, {
                ...input,
                ci: {
                    repository: ci.repository,
                    runId: ci.runId,
                    attempt: ci.attempt,
                },
            }),
        ),
    ).rejects.toThrow("Expected a GitHub job ID or runner name");
    await expect(
        Effect.runPromise(
            pushSindriResults(destination, {
                ...input,
                ci: { ...ci, repository: "Dusk-Studio/dsK" },
            }),
        ),
    ).rejects.toThrow("repository");
    expect(send).not.toHaveBeenCalled();
    await expect(
        Effect.runPromise(pushSindriResults(destination, input)),
    ).rejects.toThrow("Update the DSP pin");
});

it.each(["?", "#"])(
    "rejects an empty %s marker on the destination before sending",
    async (marker) => {
        const send = vi.fn(async () => new Response(null, { status: 204 }));
        vi.stubGlobal("fetch", send);
        await expect(
            Effect.runPromise(
                pushSindriResults(
                    { ...destination, url: `${destination.url}prefix${marker}` },
                    { ...sindriMetadata, results: sindriReport },
                ),
            ),
        ).rejects.toThrow("without credentials, query or fragment");
        expect(send).not.toHaveBeenCalled();
    },
);

it("reads a lower contract before validating the payload", () => {
    const old = { contract: 0, report: "old report shape" };
    expect(Schema.decodeUnknownSync(pushEnvelope)(old)).toEqual({ contract: 0 });
});
