import {
    spawn,
    spawnSync,
    type ChildProcessWithoutNullStreams,
} from "node:child_process";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, expect, test } from "vitest";

const bun = spawnSync("bun", ["-p", "process.execPath"], {
    encoding: "utf8",
}).stdout.trim();
const cli = fileURLToPath(new URL("../heavy-cli.ts", import.meta.url));
const sindri = fileURLToPath(new URL("../cli.ts", import.meta.url));
const roots: string[] = [];
const children: ChildProcessWithoutNullStreams[] = [];

afterEach(async () => {
    await Promise.all(
        children.splice(0).map(async (child) => {
            if (child.pid !== undefined) {
                try {
                    process.kill(-child.pid, "SIGKILL");
                } catch (error) {
                    if (
                        !(error instanceof Error) ||
                        !("code" in error) ||
                        error.code !== "ESRCH"
                    )
                        throw error;
                }
            }
            await closed(child);
        }),
    );
    for (const root of roots.splice(0))
        rmSync(root, { recursive: true, force: true });
});

function cache() {
    const root = mkdtempSync(join(tmpdir(), "dsp-heavy-test-"));
    roots.push(root);
    return root;
}

function closed(child: ChildProcessWithoutNullStreams) {
    if (child.exitCode !== null || child.signalCode !== null)
        return Promise.resolve({
            code: child.exitCode,
            signal: child.signalCode,
        });
    return new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve) => {
            child.once("exit", (code, signal) => resolve({ code, signal }));
        },
    );
}

function run(
    root: string,
    command: string[],
    env: Record<string, string> = {},
    entry = cli,
) {
    const hostCache = env.XDG_CACHE_HOME ?? root;
    const slotsFile = join(hostCache, "dsp-heavy", "slots");
    if (!existsSync(slotsFile)) {
        mkdirSync(join(hostCache, "dsp-heavy"), { recursive: true });
        writeFileSync(slotsFile, env.DSP_HEAVY_SLOTS || "2");
    }
    const child = spawn(bun, [entry, ...command], {
        detached: true,
        cwd: root,
        env: {
            ...process.env,
            CI: "false",
            DSP_HEAVY_ACTIVE: "",
            DSP_HEAVY_SLOTS: "0",
            DSP_HEAVY_REPO_SLOTS: "3",
            XDG_CACHE_HOME: root,
            ...env,
        },
    });
    children.push(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data: Buffer) => {
        stdout += data.toString();
    });
    child.stderr.on("data", (data: Buffer) => {
        stderr += data.toString();
    });
    return { child, stdout: () => stdout, stderr: () => stderr };
}

function holder(root: string, name: string, env: Record<string, string> = {}) {
    return run(
        root,
        ["node", "-e", "console.log(process.pid); process.stdin.resume();", name],
        env,
    );
}

// A real wait is the behavior: queued commands must stay stopped while the pool is full.
async function waiting(job: ReturnType<typeof run>, pool?: string) {
    if (pool) await expect.poll(job.stderr).toContain(`waiting for ${pool}`);
    else
        await expect
            .poll(job.stderr)
            .toMatch(/waiting for (global pool|repo cap)/);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(job.stdout()).toBe("");
}

test("waits for either of two slots and names the live holders", async () => {
    const root = cache();
    const first = holder(root, "first-holder");
    const second = holder(root, "second-holder");
    await expect.poll(first.stdout).toMatch(/\d+/);
    await expect.poll(second.stdout).toMatch(/\d+/);
    const third = holder(root, "third-holder");
    await waiting(third);
    expect(third.stderr()).toContain(`PID ${first.child.pid}`);
    expect(third.stderr()).toContain(`PID ${second.child.pid}`);
    expect(third.stderr()).toContain("first-holder");
    expect(third.stderr()).toContain("second-holder");
    second.child.stdin.end();
    await expect.poll(third.stdout).toMatch(/\d+/);
    expect(first.child.exitCode).toBeNull();
    expect(third.stderr().match(/waiting for global pool/g)).toHaveLength(1);
});

test("SIGKILL frees the descriptor lock", async () => {
    const root = cache();
    const first = holder(root, "killed-holder", { DSP_HEAVY_SLOTS: "1" });
    await expect.poll(first.stdout).toMatch(/\d+/);
    const next = holder(root, "next-holder", { DSP_HEAVY_SLOTS: "1" });
    await waiting(next);
    first.child.kill("SIGKILL");
    await expect.poll(next.stdout).toMatch(/\d+/);
});

test.each(["exit", "SIGKILL"])(
    "background descendants cannot keep the slot after command %s",
    async (end) => {
        const root = cache();
        const parent = run(
            root,
            [
                "bash",
                "-c",
                'sleep 300 >/dev/null 2>&1 & echo "$! $$"; if [[ "$1" == SIGKILL ]]; then read -r; fi',
                "holder",
                end,
            ],
            { DSP_HEAVY_SLOTS: "1", DSP_HEAVY_REPO_SLOTS: "1" },
        );
        await expect.poll(parent.stdout).toMatch(/\d+ \d+/);
        const [background, command] = parent
            .stdout()
            .trim()
            .split(" ")
            .map(Number);
        if (background === undefined || command === undefined)
            throw new Error("Missing child PIDs");
        if (end === "SIGKILL") process.kill(command, "SIGKILL");
        expect(await closed(parent.child)).toEqual(
            end === "SIGKILL"
                ? { code: null, signal: "SIGKILL" }
                : { code: 0, signal: null },
        );
        expect(() => process.kill(background, 0)).not.toThrow();
        const next = holder(root, "after-background", {
            DSP_HEAVY_SLOTS: "1",
            DSP_HEAVY_REPO_SLOTS: "1",
        });
        await expect.poll(next.stdout).toMatch(/\d+/);
        expect(() => process.kill(background, 0)).not.toThrow();
    },
);

test("a canceled waiter exits by signal and leaves no claimed slot", async () => {
    const root = cache();
    const first = holder(root, "holder", { DSP_HEAVY_SLOTS: "1" });
    await expect.poll(first.stdout).toMatch(/\d+/);
    const canceled = holder(root, "canceled", { DSP_HEAVY_SLOTS: "1" });
    await waiting(canceled);
    canceled.child.kill("SIGTERM");
    expect(await closed(canceled.child)).toEqual({
        code: null,
        signal: "SIGTERM",
    });
    first.child.stdin.end();
    await closed(first.child);
    const next = run(root, ["node", "-e", 'console.log("ran")'], {
        DSP_HEAVY_SLOTS: "1",
    });
    expect((await closed(next.child)).code).toBe(0);
    expect(next.stdout()).toBe("ran\n");
});

test("preserves stdio and exit status and forwards signals", async () => {
    const result = run(cache(), [
        "node",
        "-e",
        'console.log(process.ppid); console.error("stderr"); process.exit(37)',
    ]);
    expect(await closed(result.child)).toEqual({ code: 37, signal: null });
    expect(result.stdout().trim()).toBe(String(result.child.pid));
    expect(result.stderr().trim()).toBe("stderr");
    const numeric = run(cache(), ["node", "-e", "process.exit(143)"]);
    expect(await closed(numeric.child)).toEqual({ code: 143, signal: null });
    const forwarded: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGUSR2"];
    for (const signal of forwarded) {
        const signaled = holder(cache(), "signaled");
        await expect.poll(signaled.stdout).toMatch(/\d+/);
        signaled.child.kill(signal);
        expect(await closed(signaled.child)).toEqual({ code: null, signal });
    }
    const handled = run(cache(), [
        "node",
        "-e",
        'process.on("SIGTERM", () => process.exit(19)); console.log("ready"); process.stdin.resume()',
    ]);
    await expect.poll(handled.stdout).toContain("ready");
    handled.child.kill("SIGTERM");
    expect(await closed(handled.child)).toEqual({ code: 19, signal: null });
    const self = run(cache(), [
        "node",
        "-e",
        'process.kill(process.pid, "SIGINT")',
    ]);
    expect(await closed(self.child)).toEqual({ code: null, signal: "SIGINT" });
});

test.each([{ CI: "true", DSP_HEAVY_SLOTS: "" }])(
    "unlimited with %j",
    async (env) => {
        const root = cache();
        const first = holder(root, "holder", { DSP_HEAVY_SLOTS: "1" });
        await expect.poll(first.stdout).toMatch(/\d+/);
        const next = run(root, ["node", "-e", 'console.log("ran")'], env);
        expect(await closed(next.child)).toEqual({ code: 0, signal: null });
        expect(next.stdout()).toBe("ran\n");
    },
);

test("uses the host slot count and honors an explicit CI limit", async () => {
    const root = cache();
    mkdirSync(join(root, "dsp-heavy"));
    writeFileSync(join(root, "dsp-heavy", "slots"), "3");
    const holders = Array.from({ length: 3 }, (_, i) =>
        holder(root, `holder-${i}`, {
            DSP_HEAVY_SLOTS: "",
            DSP_HEAVY_REPO_SLOTS: "3",
        }),
    );
    for (const job of holders) await expect.poll(job.stdout).toMatch(/\d+/);
    const fourth = holder(root, "fourth", {
        DSP_HEAVY_SLOTS: "",
        DSP_HEAVY_REPO_SLOTS: "4",
    });
    await waiting(fourth);
    fourth.child.kill("SIGTERM");
    await closed(fourth.child);
    const ci = holder(root, "ci", {
        CI: "true",
        DSP_HEAVY_SLOTS: "1",
        DSP_HEAVY_REPO_SLOTS: "4",
    });
    await waiting(ci, "repo cap");
});

test.each(["-1", "1.5", "wat", "2x"])(
    "rejects invalid DSP_HEAVY_SLOTS=%s",
    async (value) => {
        const job = run(cache(), ["node", "-e", 'console.log("ran")'], {
            DSP_HEAVY_SLOTS: value,
        });
        expect((await closed(job.child)).code).toBe(2);
        expect(job.stdout()).toBe("");
        expect(job.stderr()).toContain("DSP_HEAVY_SLOTS");
    },
);

test("nested sindri quality inherits the slot and standalone quality queues", async () => {
    const root = cache();
    // Outside Git, quality exits with its config error after slot acquisition, without running heavy tools.
    const nested = run(root, [bun, sindri, "quality", "--json"], {
        DSP_HEAVY_SLOTS: "1",
        DSP_HEAVY_REPO_SLOTS: "1",
        GIT_CEILING_DIRECTORIES: "/",
    });
    expect((await closed(nested.child)).code).toBe(2);
    expect(nested.stderr()).not.toContain("waiting for global pool");
    expect(nested.stdout()).toContain("CONFIG_ERROR");
    const held = holder(root, "standalone-holder", { DSP_HEAVY_SLOTS: "1" });
    await expect.poll(held.stdout).toMatch(/\d+/);
    const standalone = run(
        root,
        ["quality", "--json"],
        { DSP_HEAVY_SLOTS: "1" },
        sindri,
    );
    await waiting(standalone);
    held.child.stdin.end();
    expect((await closed(standalone.child)).code).toBe(2);
    expect(standalone.stdout()).toContain("CONFIG_ERROR");
});

test("quality holds its slot throughout configured commands", async () => {
    const root = cache();
    const script =
        'const fs = require("node:fs"); const watcher = fs.watch(".", () => { if (fs.existsSync("release")) watcher.close(); }); fs.writeFileSync("ready", "ready");';
    writeFileSync(
        join(root, "package.json"),
        '{"name":"fixture","type":"module"}',
    );
    writeFileSync(join(root, ".gitignore"), "dsp-heavy/\nready\nrelease\n");
    writeFileSync(join(root, ".prettierignore"), "**/*\n");
    writeFileSync(
        join(root, "knip.json"),
        '{"entry":["**/*.ts"],"project":["**/*.ts"],"typescript":false}',
    );
    writeFileSync(
        join(root, "sindri.config.ts"),
        `export default ${JSON.stringify({ project: { name: "fixture" }, quality: { commands: [{ name: "hold", command: ["node", "-e", script] }] } })};`,
    );
    expect(spawnSync("git", ["init", "--quiet"], { cwd: root }).status).toBe(0);
    expect(spawnSync("git", ["add", "."], { cwd: root }).status).toBe(0);
    const quality = run(
        root,
        ["quality", "--json"],
        { DSP_HEAVY_SLOTS: "1" },
        sindri,
    );
    await expect
        .poll(() => existsSync(join(root, "ready")), { timeout: 5000 })
        .toBe(true);
    const next = holder(root, "after-quality", { DSP_HEAVY_SLOTS: "1" });
    await waiting(next);
    writeFileSync(join(root, "release"), "release");
    expect(
        await closed(quality.child),
        quality.stderr() + quality.stdout(),
    ).toEqual({ code: 0, signal: null });
    await expect.poll(next.stdout).toMatch(/\d+/);
});

function git(root: string, args: string[]) {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
}

test.each(["-h", "--help"])(
    "lint queues when %s is a literal path and prints help when it is a flag",
    async (flag) => {
        const root = cache();
        git(root, ["init", "--quiet"]);
        writeFileSync(
            join(root, "sindri.config.ts"),
            'export default { project: { name: "fixture" } };',
        );
        mkdirSync(join(root, "packages"));
        writeFileSync(join(root, "packages/example.ts"), "export {};");
        const env = { DSP_HEAVY_SLOTS: "1", DSP_HEAVY_REPO_SLOTS: "1" };
        const held = holder(root, "lint-holder", env);
        await expect.poll(held.stdout).toMatch(/\d+/);
        const help = run(root, ["lint", flag], env, sindri);
        expect((await closed(help.child)).code).toBe(0);
        expect(help.stdout()).toContain("Usage: sindri");
        const lint = run(root, ["lint", "--", "packages", flag], env, sindri);
        await waiting(lint, "repo cap");
        held.child.stdin.end();
        expect((await closed(lint.child)).code, lint.stderr()).toBe(0);
        expect(lint.stdout()).toContain("Ran: oxlint");
    },
);

test.each([true, false])(
    "the default repo cap leaves a global slot for another repo (git=%s)",
    async (inGit) => {
        const sharedCache = cache();
        const repoA = cache();
        const repoB = cache();
        if (inGit) {
            git(repoA, ["init", "--quiet"]);
            git(repoB, ["init", "--quiet"]);
        }
        const env = {
            XDG_CACHE_HOME: sharedCache,
            DSP_HEAVY_SLOTS: "3",
            DSP_HEAVY_REPO_SLOTS: "",
        };
        const first = holder(repoA, "first-A", env);
        const second = holder(repoA, "second-A", env);
        await expect.poll(first.stdout).toMatch(/\d+/);
        await expect.poll(second.stdout).toMatch(/\d+/);
        const third = holder(repoA, "third-A", env);
        await waiting(third, "repo cap");
        expect(third.stderr()).toContain(`PID ${first.child.pid}`);
        expect(third.stderr()).toContain(`PID ${second.child.pid}`);
        const other = holder(repoB, "first-B", env);
        await expect.poll(other.stdout).toMatch(/\d+/);
        expect(third.stdout()).toBe("");
        second.child.stdin.end();
        await expect.poll(third.stdout).toMatch(/\d+/);
    },
);

test("worktrees share a repo cap and SIGKILL frees both locks", async () => {
    const root = cache();
    const linked = join(cache(), "linked");
    git(root, ["init", "--quiet"]);
    git(root, [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        "fixture",
    ]);
    git(root, ["worktree", "add", "--quiet", "--detach", linked]);
    const env = {
        XDG_CACHE_HOME: cache(),
        DSP_HEAVY_SLOTS: "1",
        DSP_HEAVY_REPO_SLOTS: "1",
    };
    const first = holder(root, "main-worktree", env);
    await expect.poll(first.stdout).toMatch(/\d+/);
    const next = holder(linked, "linked-worktree", env);
    await waiting(next, "repo cap");
    expect(next.stderr()).toContain("main-worktree");
    first.child.kill("SIGKILL");
    await expect.poll(next.stdout).toMatch(/\d+/);
});

test.each(["0", "-1", "1.5", "wat", "2x", "9007199254740992"])(
    "rejects invalid DSP_HEAVY_REPO_SLOTS=%s",
    async (value) => {
        const job = run(cache(), ["node", "-e", 'console.log("ran")'], {
            DSP_HEAVY_REPO_SLOTS: value,
        });
        expect((await closed(job.child)).code).toBe(2);
        expect(job.stdout()).toBe("");
        expect(job.stderr()).toContain("DSP_HEAVY_REPO_SLOTS");
    },
);

test.each<NodeJS.Signals>(["SIGTERM", "SIGKILL"])(
    "a global waiter releases its repo lock on %s",
    async (signal) => {
        const repoA = cache();
        const repoB = cache();
        const env = {
            XDG_CACHE_HOME: cache(),
            DSP_HEAVY_SLOTS: "1",
            DSP_HEAVY_REPO_SLOTS: "1",
        };
        const first = holder(repoA, "global-holder", env);
        await expect.poll(first.stdout).toMatch(/\d+/);
        const canceled = holder(repoB, "global-waiter", env);
        await waiting(canceled);
        canceled.child.kill(signal);
        expect(await closed(canceled.child)).toEqual({ code: null, signal });
        const next = holder(repoB, "replacement", env);
        await waiting(next);
        expect(next.stderr()).not.toContain("waiting for repo cap");
        first.child.stdin.end();
        await expect.poll(next.stdout).toMatch(/\d+/);
    },
);

test("different caller limits use every slot in the same host pool", async () => {
    const sharedCache = cache();
    mkdirSync(join(sharedCache, "dsp-heavy"));
    writeFileSync(join(sharedCache, "dsp-heavy", "slots"), "3");
    const env = { XDG_CACHE_HOME: sharedCache, DSP_HEAVY_REPO_SLOTS: "4" };
    const first = holder(cache(), "low-limit", { ...env, DSP_HEAVY_SLOTS: "1" });
    await expect.poll(first.stdout).toMatch(/\d+/);
    const highRepo = cache();
    const second = holder(highRepo, "high-limit-1", {
        ...env,
        DSP_HEAVY_SLOTS: "8",
    });
    const third = holder(highRepo, "high-limit-2", {
        ...env,
        DSP_HEAVY_SLOTS: "8",
    });
    await expect.poll(second.stdout).toMatch(/\d+/);
    await expect.poll(third.stdout).toMatch(/\d+/);
    const next = holder(cache(), "another-low-limit", {
        ...env,
        DSP_HEAVY_SLOTS: "1",
    });
    await waiting(next, "global pool");
    third.child.stdin.end();
    await expect.poll(next.stdout).toMatch(/\d+/);
    expect(first.child.exitCode).toBeNull();
    expect(second.child.exitCode).toBeNull();
});

test("a caller limit queues its repo without restricting the host slot range", async () => {
    const sharedCache = cache();
    mkdirSync(join(sharedCache, "dsp-heavy"));
    writeFileSync(join(sharedCache, "dsp-heavy", "slots"), "3");
    const repo = cache();
    const env = { XDG_CACHE_HOME: sharedCache, DSP_HEAVY_SLOTS: "1" };
    const first = holder(repo, "first", env);
    await expect.poll(first.stdout).toMatch(/\d+/);
    const next = holder(repo, "same-repo", env);
    await waiting(next, "repo cap");
    const other = holder(cache(), "other-repo", env);
    await expect.poll(other.stdout).toMatch(/\d+/);
    first.child.stdin.end();
    await expect.poll(next.stdout).toMatch(/\d+/);
});

test("local zero cannot bypass the host cap", async () => {
    const root = cache();
    const first = holder(root, "holder", { DSP_HEAVY_SLOTS: "1" });
    await expect.poll(first.stdout).toMatch(/\d+/);
    const next = holder(cache(), "local-zero", {
        XDG_CACHE_HOME: root,
        DSP_HEAVY_SLOTS: "0",
    });
    await waiting(next, "global pool");
    first.child.stdin.end();
    await expect.poll(next.stdout).toMatch(/\d+/);
});

test.each(["0", "-1", "wat", "2.5", "9007199254740992"])(
    "rejects invalid host slots file %s",
    async (value) => {
        const root = cache();
        mkdirSync(join(root, "dsp-heavy"));
        writeFileSync(join(root, "dsp-heavy", "slots"), value);
        const job = run(root, ["node", "-e", 'console.log("ran")']);
        expect((await closed(job.child)).code).toBe(2);
        expect(job.stdout()).toBe("");
        expect(job.stderr()).toContain("slots must contain a positive integer");
    },
);
