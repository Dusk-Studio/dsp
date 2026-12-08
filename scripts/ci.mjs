import { spawnSync } from "node:child_process";
import {
    appendFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cacheEnv = { DSP_TURBO_CACHE: process.env.DSP_TURBO_CACHE };
for (const key of [
    "TURBO_API",
    "TURBO_TEAM",
    "TURBO_TOKEN",
    "TURBO_REMOTE_CACHE_SIGNATURE_KEY",
]) {
    cacheEnv[`DSP_${key}`] = process.env[`DSP_${key}`] ?? process.env[key];
    delete process.env[key];
}
for (const name of Object.keys(process.env)) {
    if (name.startsWith("DSP_TURBO_")) delete process.env[name];
}

const browserReports = "ci-reports/browser-blob";
const reportJobs = {
    browser: { directory: browserReports, variable: "CI_BROWSER_SHARD" },
    unit: { directory: "ci-reports/unit", variable: "CI_UNIT_SHARD" },
    db:
        process.env.CI_DB_SHARD === undefined
            ? undefined
            : {
                  directory: "ci-reports/db",
                  variable: "CI_DB_SHARD",
                  summary: true,
              },
};

function writeShardResult(report, shard, result) {
    mkdirSync(report.directory, { recursive: true });
    if (report.summary) {
        const [index] = shard.split("/");
        writeFileSync(
            `${report.directory}/shard-${index}.md`,
            `## DB shard ${shard}\n\n${result}\n`,
        );
    } else {
        const name = shard.replace("/", "-of-");
        writeFileSync(
            `${report.directory}/dsp-shard-${name}.result`,
            `${result}\n`,
        );
    }
}

function mergeBrowserResults() {
    const markerName = /^dsp-shard-([1-9]\d*)-of-([1-9]\d*)\.result$/;
    const markers = existsSync(browserReports)
        ? readdirSync(browserReports).filter((file) => markerName.test(file))
        : [];
    const expected = Number(markers[0]?.match(markerName)?.[2] ?? 0);
    const complete =
        expected > 0 &&
        markers.length === expected &&
        markers.every((file) => {
            const [, index, total] = file.match(markerName);
            return Number(index) <= expected && Number(total) === expected;
        });
    const results = markers.map((file) =>
        readFileSync(`${browserReports}/${file}`, "utf8")
            .split("\n", 1)[0]
            .trim(),
    );
    const passed = results.filter((result) => result === "passed").length;
    const skipped = results.filter((result) => result === "skipped").length;
    const failedShards = markers
        .filter((_, index) => !["passed", "skipped"].includes(results[index]))
        .map((file) => {
            const [, index, total] = file.match(markerName);
            return `${index}/${total}`;
        });
    const summaryLines = [
        "## Browser self-tests",
        `${passed} passed, ${skipped} skipped, ${failedShards.length} failed.`,
    ];
    if (!complete) {
        summaryLines.push(
            expected > 0
                ? `Expected results from all ${expected} browser shards. Found ${results.length} result markers.`
                : "No browser shard results were uploaded.",
        );
    }
    if (failedShards.length > 0) {
        summaryLines.push(`Failed shards: ${failedShards.join(", ")}.`);
    }
    const summary = `${summaryLines.join("\n\n")}\n`;
    console.log(summary);
    if (process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
    }
    if (failedShards.length > 0 || !complete) process.exitCode = 1;
}

function comparisonBase() {
    if (!process.env.GITHUB_EVENT_PATH) return;
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    const base = event.pull_request?.base.sha ?? event.before;
    // Turbo compares from the merge base. Run everything if that differs from the event base.
    if (
        /^[a-f0-9]{40}$/.test(base) &&
        spawnSync("git", ["merge-base", "--is-ancestor", base, "HEAD"]).status ===
            0
    ) {
        return base;
    }
}

function changedPaths(base) {
    const diff = spawnSync(
        "git",
        ["diff", "--name-only", "--no-renames", "-z", base, "HEAD"],
        {
            encoding: "utf8",
        },
    );
    if (diff.status === 0) return diff.stdout.split("\0").filter(Boolean);
}

function runWithEnv(env, command, ...args) {
    if (env.CI_TREE_PROOF_REQUESTED === "1") {
        // A nested CI wiring fixture must not qualify the outer stage's proof.
        env = { ...env };
        delete env.CI_TREE_PROOF_REQUESTED;
    }
    const result = spawnSync(command, args, { env, stdio: "inherit" });
    if (result.error) console.error(result.error.message);
    return result.status ?? 1;
}

function run(command, ...args) {
    return runWithEnv(process.env, command, ...args);
}

function reportDirectories() {
    try {
        return readdirSync(".reports", { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name);
    } catch (error) {
        if (error.code === "ENOENT") return [];
    }
}

function readEvidence(path) {
    try {
        return JSON.parse(readFileSync(path, "utf8"));
    } catch {
        // A missing or unreadable CI report cannot prove the stage ran.
    }
}

function ranTests(kind, previous) {
    if (!previous) return false;
    const fresh = reportDirectories()
        ?.filter((id) => !previous.has(id))
        .map((id) => readEvidence(join(".reports", id, "report.json")));
    if (
        !fresh ||
        fresh.some((result) => typeof result?.scope?.kind !== "string")
    ) {
        return false;
    }
    const reports = fresh.filter((result) => result.scope.kind === kind);
    return (
        // A stage that reused any test result did not run all of its selected suites.
        reports.every(
            (result) =>
                result.status === "passed" &&
                !/turbo (?:local|remote) cache hit$/u.test(result.note ?? ""),
        ) &&
        reports.some(({ totals }) =>
            [totals?.passed, totals?.flaky].some(
                (count) => Number.isSafeInteger(count) && count > 0,
            ),
        )
    );
}

function reportMtime(path) {
    try {
        return statSync(path, { bigint: true }).mtimeNs;
    } catch (error) {
        if (error.code === "ENOENT") return null;
    }
}

function readShard(variable) {
    const shard = process.env[variable] ?? "1/1";
    const [index, count] = shard.split("/").map(Number);
    if (!/^[1-9]\d*\/[1-9]\d*$/.test(shard) || index > count) {
        throw new Error(`Invalid ${variable}: ${shard}`);
    }
    return shard;
}

function vitestArgs(shard) {
    const reporter = fileURLToPath(new URL("ci-reporter.mjs", import.meta.url));
    return [
        "--",
        "--reporter=default",
        ...(process.env.GITHUB_ACTIONS === "true"
            ? ["--reporter=github-actions"]
            : []),
        `--reporter=${reporter}`,
        ...(shard === "1/1" ? [] : [`--shard=${shard}`, "--passWithNoTests"]),
    ];
}

const job = process.argv[2];
if (job === "browser:merge") {
    mergeBrowserResults();
    process.exit(process.exitCode ?? 0);
}
if (!["gate", "db", "browser", "unit"].includes(job)) {
    throw new Error(`Unknown CI job: ${job}`);
}

const staticOnly = job === "gate" && process.env.CI_STATIC_ONLY === "1";
const proofRequested =
    !staticOnly &&
    process.env.CI_TREE_PROOF_REQUESTED === "1" &&
    Boolean(process.env.GITHUB_OUTPUT);
const report = reportJobs[job];
const shard = report ? readShard(report.variable) : "1/1";

const base =
    process.env.CI_TREE_PROOF === "rejected" ? undefined : comparisonBase();
const changes = base ? changedPaths(base) : undefined;
const codeChanges = changes?.filter((path) => !path.endsWith(".md"));
if (!staticOnly && codeChanges?.length === 0) {
    if (report) writeShardResult(report, shard, "skipped\nMarkdown-only changes");
    console.log(
        "No code changes. Skipping CI dependency installation and checks.",
    );
    process.exit(0);
}

const packageChanges = codeChanges?.every((path) => {
    const [directory, name] = path.split("/");
    return (
        directory === "packages" &&
        name &&
        existsSync(`packages/${name}/package.json`)
    );
});
const scope = packageChanges ? ["--affected"] : [];
if (packageChanges) {
    process.env.TURBO_SCM_BASE = base;
    process.env.TURBO_SCM_HEAD = "HEAD";
}

if (report) writeShardResult(report, shard, "failed");
const installStatus = run("pnpm", "install", "--frozen-lockfile");
if (installStatus !== 0) process.exit(installStatus);

let status = 0;
let proofEligible = proofRequested;
function stage(args) {
    const result = run("pnpm", ...args);
    status ||= result;
}

function runTestStage(task, options) {
    const args = [
        options[0],
        ...scope,
        ...options.slice(1),
        ...vitestArgs(shard),
    ];
    if (!cacheEnv.DSP_TURBO_CACHE) {
        stage(
            task === "test:browser"
                ? ["exec", "turbo", task, ...args]
                : [task, ...args],
        );
        return;
    }

    // Keep direct Turbo commands and CI without a remote cache uncached.
    const config = JSON.parse(readFileSync("turbo.json", "utf8"));
    config.tasks[task].cache = true;
    config.remoteCache = { signature: true };
    const directory = mkdtempSync(join(tmpdir(), "dsp-turbo-"));
    const configPath = join(directory, "turbo.json");
    const env = {
        ...process.env,
        ...cacheEnv,
        TURBO_ROOT_TURBO_JSON: configPath,
    };
    if (task === "test:db") {
        env.DSP_CI_DB_TARGETS = ["TEST_DATABASE_URL", "REDIS_URL"]
            .map((key) => {
                if (!env[key]) return "";
                const service = new URL(env[key]);
                return `${service.protocol}//${service.host}${service.pathname}`;
            })
            .join(" ");
    }
    try {
        writeFileSync(configPath, JSON.stringify(config));
        const runner = fileURLToPath(new URL("ci-turbo.mjs", import.meta.url));
        const result = runWithEnv(
            env,
            process.execPath,
            runner,
            task,
            ...(task === "test:db" ? ["--concurrency=1"] : []),
            ...args,
        );
        status ||= result;
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

function testStage(task, options) {
    const before = proofEligible ? reportDirectories() : undefined;
    runTestStage(task, options);
    if (proofEligible) {
        proofEligible =
            status === 0 && ranTests(task.slice(5), before && new Set(before));
    }
}

if (job === "browser") {
    testStage("test:browser", ["--log-order=stream"]);
} else {
    // Gate tools such as Knip load the DB Vitest configs, which require the test database URL.
    if (process.env.GITHUB_ACTIONS === "true") {
        const database = new URL(process.env.TEST_DATABASE_URL);
        if (
            database.protocol !== "postgresql:" ||
            database.host !== "localhost:5432" ||
            database.pathname !== "/ci_test"
        ) {
            throw new Error("DSP requires the disposable CI Postgres service");
        }
        if (!staticOnly) {
            const databaseStatus = run(
                "createdb",
                "--maintenance-db",
                database.href,
                "dusk_shared_test",
            );
            if (databaseStatus !== 0) process.exit(databaseStatus);
        }
        database.pathname = "/dusk_shared_test";
        process.env.TEST_DATABASE_URL = database.href;
    }
    process.env.NODE_ENV = "test";
    if (job === "db") {
        testStage("test:db", ["--continue=always"]);
    } else {
        if (job === "gate") {
            mkdirSync("ci-reports", { recursive: true });
            const sindriReport = "ci-reports/sindri.json";
            const before = proofEligible ? reportMtime(sindriReport) : undefined;
            stage(["quality", "--json-file", sindriReport]);
            if (proofEligible) {
                const after = reportMtime(sindriReport);
                const result =
                    before !== undefined && after != null && before !== after
                        ? readEvidence(sindriReport)
                        : undefined;
                proofEligible =
                    status === 0 &&
                    Array.isArray(result?.checkRuns) &&
                    result.checkRuns.length > 0;
            }
        }
        if (
            !staticOnly &&
            (job === "unit" || process.env.CI_UNIT_SHARDED !== "1")
        ) {
            testStage("test:unit", [
                "--continue=always",
                "--filter=!@dusk/test-reporters",
            ]);
        }
    }
}

if (report && status === 0) writeShardResult(report, shard, "passed");
if (proofEligible && status === 0) {
    appendFileSync(process.env.GITHUB_OUTPUT, "dsp-tree-tested=true\n");
}
process.exitCode = status;
