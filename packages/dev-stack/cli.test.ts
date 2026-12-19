import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempDisposableSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));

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

describe("dsp-dev CLI under Bun without node or pnpm on PATH", () => {
    it("runs ls, down and test usage directly through its shebang", () => {
        using binDir = mkdtempDisposableSync(join(tmpdir(), "dsp-dev-bin-"));
        using cacheDir = mkdtempDisposableSync(join(tmpdir(), "dsp-dev-cache-"));
        const env = {
            PATH: bunOnlyBinDir(binDir.path),
            HOME: cacheDir.path,
            XDG_CACHE_HOME: cacheDir.path,
        };

        const ls = spawnSync(cli, ["ls"], { env, encoding: "utf8" });
        expect(ls.error).toBeUndefined();
        expect(ls.status).toBe(0);

        const down = spawnSync(cli, ["down"], { env, encoding: "utf8" });
        expect(down.error).toBeUndefined();
        expect(down.status).toBe(0);
        expect(down.stdout).toContain("No dev lane running");

        const usage = spawnSync(cli, ["test"], { env, encoding: "utf8" });
        expect(usage.error).toBeUndefined();
        expect(usage.status).toBe(1);
        expect(usage.stderr).toContain("Usage: dsp-dev test <command> [args...]");
    });

    const hasValkeyAndSetpriv =
        spawnSync("valkey-server", ["--version"]).status === 0 &&
        spawnSync("setpriv", ["--version"]).status === 0;

    it.skipIf(!hasValkeyAndSetpriv)(
        "runs dsp-dev test with isolated Valkey without node or pnpm on PATH",
        () => {
            using binDir = mkdtempDisposableSync(join(tmpdir(), "dsp-dev-bin-"));
            using cacheDir = mkdtempDisposableSync(
                join(tmpdir(), "dsp-dev-cache-"),
            );
            const env = {
                PATH: bunOnlyBinDir(binDir.path, [
                    "bash",
                    "setpriv",
                    "valkey-server",
                ]),
                HOME: cacheDir.path,
                XDG_CACHE_HOME: cacheDir.path,
            };

            const result = spawnSync(
                cli,
                [
                    "test",
                    "bash",
                    "-c",
                    'test -n "$REDIS_URL" && test -n "$TEST_DB_LANE" && exit 17',
                ],
                { env, encoding: "utf8" },
            );
            expect(result.error).toBeUndefined();
            expect(result.status).toBe(17);
        },
    );
});
