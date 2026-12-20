import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempDisposableSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { classify, readVitestReport } from "./prove.ts";

const cli = fileURLToPath(new URL("./prove-cli.ts", import.meta.url));

function bunOnlyBinDir(dir: string, tools: string[] = []) {
    const bun = execFileSync("bun", ["-e", "console.log(process.execPath)"], {
        encoding: "utf8",
    }).trim();
    symlinkSync(bun, join(dir, "bun"));
    for (const tool of tools) {
        const resolved = spawnSync("bash", ["-c", 'command -v "$1"', "_", tool], {
            encoding: "utf8",
        }).stdout.trim();
        if (resolved) symlinkSync(resolved, join(dir, tool));
    }
    return dir;
}

describe("test proof", () => {
    it("only proves an assertion that fails on base and passes on head", () => {
        expect(classify("assertion", "pass")).toBe("proven");
        expect(classify("pass", "pass")).toBe("passes on base");
        expect(classify("unavailable", "pass")).toBe("cannot load on base");
        expect(classify("assertion", "unavailable")).toBe("failed on head");
    });
    it("rejects load failures, empty suites and non-assertion errors", () => {
        expect(
            readVitestReport({ testResults: [{ assertionResults: [] }] }, 1),
        ).toBe("unavailable");
        expect(
            readVitestReport(
                {
                    testResults: [
                        {
                            assertionResults: [
                                {
                                    status: "failed",
                                    failureMessages: ["Error: missing fixture"],
                                },
                            ],
                        },
                    ],
                },
                1,
            ),
        ).toBe("unavailable");
        expect(
            readVitestReport(
                {
                    testResults: [
                        {
                            assertionResults: [
                                {
                                    status: "failed",
                                    failureMessages: [
                                        "AssertionError: expected 1",
                                    ],
                                },
                            ],
                        },
                    ],
                },
                1,
            ),
        ).toBe("assertion");
        expect(
            readVitestReport(
                { testResults: [{ assertionResults: [{ status: "passed" }] }] },
                0,
            ),
        ).toBe("pass");
    });

    it("runs dsp-prove directly under Bun without node or pnpm on PATH", () => {
        using binDir = mkdtempDisposableSync(join(tmpdir(), "dsp-prove-bin-"));
        using repoDir = mkdtempDisposableSync(join(tmpdir(), "dsp-prove-repo-"));
        const env = {
            PATH: bunOnlyBinDir(binDir.path, ["bash", "git"]),
            HOME: repoDir.path,
        };

        const usage = spawnSync(cli, [], {
            cwd: repoDir.path,
            env,
            encoding: "utf8",
        });
        expect(usage.error).toBeUndefined();
        expect(usage.status).toBe(2);
        expect(usage.stderr).toContain("Use --base REF --run");

        execFileSync("git", ["init", "-q"], { cwd: repoDir.path, env });
        execFileSync("git", ["config", "user.email", "test@example.test"], {
            cwd: repoDir.path,
            env,
        });
        execFileSync("git", ["config", "user.name", "Test"], {
            cwd: repoDir.path,
            env,
        });
        writeFileSync(join(repoDir.path, "sample.test.ts"), "// base\n");
        execFileSync("git", ["add", "sample.test.ts"], {
            cwd: repoDir.path,
            env,
        });
        execFileSync("git", ["commit", "-q", "-m", "base"], {
            cwd: repoDir.path,
            env,
        });
        const base = execFileSync("git", ["rev-parse", "HEAD"], {
            cwd: repoDir.path,
            env,
            encoding: "utf8",
        }).trim();

        writeFileSync(join(repoDir.path, "marker.txt"), "head\n");
        writeFileSync(join(repoDir.path, "sample.test.ts"), "// head\n");
        execFileSync("git", ["add", "sample.test.ts", "marker.txt"], {
            cwd: repoDir.path,
            env,
        });
        execFileSync("git", ["commit", "-q", "-m", "head"], {
            cwd: repoDir.path,
            env,
        });

        const runner = join(binDir.path, "fake-vitest.ts");
        writeFileSync(
            runner,
            `import { existsSync, writeFileSync } from "node:fs";
const outArg = process.argv.find((arg) => arg.startsWith("--outputFile="));
if (!outArg) process.exit(2);
const isHead = existsSync("marker.txt");
writeFileSync(
    outArg.slice("--outputFile=".length),
    JSON.stringify({
        testResults: [
            {
                assertionResults: [
                    isHead
                        ? { status: "passed" }
                        : {
                              status: "failed",
                              failureMessages: ["AssertionError: expected head"],
                          },
                ],
            },
        ],
    }),
);
process.exit(isHead ? 0 : 1);
`,
        );

        const proven = spawnSync(
            cli,
            [
                "--base",
                base,
                "--run",
                `bun '${runner}' {files}`,
                "--",
                "sample.test.ts",
            ],
            { cwd: repoDir.path, env, encoding: "utf8" },
        );
        expect(proven.error).toBeUndefined();
        expect(proven.status).toBe(0);
        expect(proven.stdout).toContain(
            "| sample.test.ts | assertion | pass | proven |",
        );
    });
});
