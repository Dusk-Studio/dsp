import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempDisposableSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Effect } from "effect";
import { expect, it } from "vitest";

import type { TestPostgres } from "./postgres.ts";
import { tunePostgres } from "./tune.ts";

const cli = fileURLToPath(new URL("./tune-cli.ts", import.meta.url));

it.each([
    "postgresql://remote.example/test_db",
    "postgresql://localhost/test_db?host=remote.example",
    "postgresql://localhost/test_db#unsafe",
    "https://localhost/test_db",
])("refuses unsafe tuning targets before querying: %s", (url) => {
    const admin: TestPostgres = {
        url,
        query: () => Effect.die("Unsafe tuning query"),
    };
    const error = Effect.runSync(tunePostgres(admin).pipe(Effect.flip));
    expect(error._tag).toBe("TestTargetError");
});

it("runs dsp-tune-postgres directly under Bun without node or pnpm on PATH", () => {
    using binDir = mkdtempDisposableSync(join(tmpdir(), "dsp-tune-bin-"));
    const bun = execFileSync("bun", ["-e", "console.log(process.execPath)"], {
        encoding: "utf8",
    }).trim();
    symlinkSync(bun, join(binDir.path, "bun"));
    const env = { PATH: binDir.path, HOME: binDir.path };

    const usage = spawnSync(cli, [], { env, encoding: "utf8" });
    expect(usage.error).toBeUndefined();
    expect(usage.status).toBe(1);
    expect(usage.stderr).toContain("Usage: dsp-tune-postgres <url>");

    const rejected = spawnSync(cli, ["postgresql://remote.example/test_db"], {
        env,
        encoding: "utf8",
    });
    expect(rejected.error).toBeUndefined();
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain(
        "Postgres tuning failed; use a loopback PostgreSQL URL and an admin role",
    );
});
