import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import { attempt, openReport, readReport } from "@dusk/test-artifacts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { Effect, FileSystem, Path, Result } from "effect";

const options = {
    project: "fixture",
    projectName: "Report fixture",
    kind: "browser",
    groups: ["smoke"],
    files: ["checkout.spec.ts"],
    command: "pnpm test:browser",
    modules: [{ id: "shop", name: "Shop" }],
    pr: "17",
} as const;

const fixture = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "dusk-report-" });
    const git = (...args: string[]) =>
        execFileSync("git", args, {
            cwd: root,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
        });
    git("init", "-b", "main");
    git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "--allow-empty",
        "--no-gpg-sign",
        "-m",
        "Report fixture",
    );
    const sha = git("rev-parse", "HEAD").trim();
    const writer = yield* openReport({ ...options, root });
    const reportFile = path.join(writer.directory, "report.json");
    const casesFile = path.join(writer.directory, "cases.jsonl");
    const lockFile = path.join(writer.directory, ".lock");
    return { fs, path, root, writer, sha, reportFile, casesFile, lockFile };
});

const checkout = {
    key: "checkout",
    title: ["Checkout", "accepts payment"],
    file: "checkout.spec.ts",
    module: "shop",
    attempt: 1,
    outcome: "passed",
    durationMs: 16,
    attachments: [],
} satisfies typeof attempt.Encoded;

it.live("reads the closed report, folded retries and their attachments", () =>
    Effect.gen(function* () {
        const { fs, path, root, writer, sha, lockFile } = yield* fixture;
        const screenshot = yield* writer.attach({
            kind: "screenshot",
            body: new Uint8Array([5, 6]),
            extension: "png",
        });
        const coverage = yield* writer.attach({
            kind: "coverage",
            source: path.join(root, ".git", "HEAD"),
        });
        const failed = {
            ...checkout,
            outcome: "failed" as const,
            attachments: [{ kind: "screenshot" as const, path: screenshot }],
        };
        yield* writer.append({
            ...failed,
            error: {
                message: "\x1b[31mDeclined\x1b[0m",
                stack: "\x1b[31mframe\x1b[0m",
            },
        });
        yield* writer.append({ ...checkout, attempt: 2 });
        yield* writer.append({ ...checkout, key: "receipt" });
        yield* writer.close();

        const { report, cases } = yield* readReport(writer.directory);
        assert.equal(report.id, writer.id);
        assert.equal(report.status, "passed");
        assert.ok(report.endedAt);
        assert.deepEqual(report.source, {
            sha,
            branch: "main",
            dirty: false,
            pr: "17",
            subject: "Report fixture",
            author: "Fixture",
        });
        assert.deepEqual(report.totals, {
            passed: 1,
            failed: 0,
            flaky: 1,
            skipped: 0,
        });
        assert.deepEqual(report.attachments, [
            { kind: "coverage", path: coverage },
        ]);
        assert.deepEqual(cases, [
            {
                ...checkout,
                attempt: 2,
                outcome: "flaky",
                attempts: [
                    { ...failed, error: { message: "Declined", stack: "frame" } },
                ],
            },
            { ...checkout, key: "receipt", attempts: [] },
        ]);
        const bytes = yield* fs.readFile(path.join(writer.directory, screenshot));
        assert.deepEqual([...bytes], [5, 6]);
        assert.equal(
            yield* fs.readFileString(path.join(writer.directory, coverage)),
            "ref: refs/heads/main\n",
        );
        assert.equal(yield* fs.exists(lockFile), false);
        const next = yield* openReport({ ...options, root });
        const { report: later } = yield* readReport(next.directory);
        assert.equal(
            later.source.dirty,
            false,
            "earlier reports are not changes",
        );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("fails a closed run when the writer records a run-level error", () =>
    Effect.gen(function* () {
        const { writer } = yield* fixture;
        yield* writer.error({ message: "\x1b[31mWorker crashed\x1b[0m" });
        yield* writer.close();
        const { report } = yield* readReport(writer.directory);
        assert.equal(report.status, "failed");
        assert.deepEqual(report.errors, [{ message: "Worker crashed" }]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("closes a cancelled run as interrupted", () =>
    Effect.gen(function* () {
        const { writer } = yield* fixture;
        yield* writer.append({ ...checkout, outcome: "failed" });
        yield* writer.close({ interrupted: true });
        const { report } = yield* readReport(writer.directory);
        assert.equal(report.status, "interrupted");
        assert.ok(report.endedAt);
        assert.equal(report.totals.failed, 1);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("reads a run with a dead writer as interrupted", () =>
    Effect.gen(function* () {
        const { fs, writer, lockFile } = yield* fixture;
        yield* writer.append(checkout);
        // No process can hold this pid on the test host.
        yield* fs.writeFileString(lockFile, "2147483647\n");
        const { report } = yield* readReport(writer.directory);
        assert.equal(report.status, "interrupted");
        assert.equal(report.endedAt, null);
        assert.equal(report.totals.passed, 1);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("skips only an unterminated final line", () =>
    Effect.gen(function* () {
        const { fs, writer, casesFile } = yield* fixture;
        yield* writer.append(checkout);
        yield* fs.writeFileString(casesFile, '{"key":', { flag: "a" });
        const { report, cases } = yield* readReport(writer.directory);
        assert.equal(report.status, "running");
        assert.equal(report.totals.passed, 1);
        assert.deepEqual(cases, [{ ...checkout, attempts: [] }]);
        yield* fs.writeFileString(casesFile, "\n", { flag: "a" });
        const complete = yield* Effect.result(readReport(writer.directory));
        assert.ok(Result.isFailure(complete), "a finished invalid line fails");
        assert.equal(complete.failure.file, casesFile);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("names the report file and invalid field when reading fails", () =>
    Effect.gen(function* () {
        const { fs, writer, reportFile } = yield* fixture;
        const contents = JSON.parse(yield* fs.readFileString(reportFile));
        yield* fs.writeFileString(
            reportFile,
            JSON.stringify({ ...contents, status: "stalled" }),
        );
        const result = yield* Effect.result(readReport(writer.directory));
        assert.ok(Result.isFailure(result));
        assert.equal(result.failure._tag, "ReportReadError");
        assert.equal(result.failure.file, reportFile);
        assert.match(result.failure.problem, /status/);
    }).pipe(Effect.provide(NodeServices.layer)),
);
