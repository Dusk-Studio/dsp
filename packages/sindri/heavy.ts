import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { execve } from "node:process";
import { fileURLToPath } from "node:url";

// Blocking flock children share the wrapper's descriptors so the notification pipe can select
// whichever slot frees first. The command never inherits the winning descriptor.
export function enterHeavySlot(command: string[]): void {
    if (process.env.DSP_HEAVY_ACTIVE === "1") return;
    const configured = process.env.DSP_HEAVY_SLOTS;
    const count = configured || "0";
    if (!/^(0|[1-9]\d*)$/.test(count) || !Number.isSafeInteger(Number(count)))
        throw new Error(
            "DSP_HEAVY_SLOTS must be 0 (no caller cap) or a positive integer",
        );
    if (count === "0" && process.env.CI === "true") return;
    const cache = process.env.XDG_CACHE_HOME || `${homedir()}/.cache`;
    const slotsFile = `${cache}/dsp-heavy/slots`;
    let hostCount = "3";
    try {
        hostCount = readFileSync(slotsFile, "utf8").trim();
    } catch (error) {
        if (
            !(error instanceof Error) ||
            !("code" in error) ||
            error.code !== "ENOENT"
        )
            throw error;
    }
    if (!/^[1-9]\d*$/.test(hostCount) || !Number.isSafeInteger(Number(hostCount)))
        throw new Error(`${slotsFile} must contain a positive integer`);
    const repoCount =
        process.env.DSP_HEAVY_REPO_SLOTS ||
        String(Math.max(1, Number(hostCount) - 1));
    if (!/^[1-9]\d*$/.test(repoCount) || !Number.isSafeInteger(Number(repoCount)))
        throw new Error("DSP_HEAVY_REPO_SLOTS must be a positive integer");
    const git = spawnSync("git", ["rev-parse", "--git-common-dir"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
    });
    const repo =
        git.status === 0
            ? realpathSync(resolve(git.stdout.trim()))
            : process.cwd();
    const repoKey = createHash("sha256").update(repo).digest("hex");
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env))
        if (value !== undefined) env[key] = value;
    if (execve === undefined)
        throw new Error("dsp-heavy requires process.execve support");
    execve(
        "/bin/bash",
        [
            "bash",
            fileURLToPath(new URL("./heavy.sh", import.meta.url)),
            hostCount,
            String(
                count === "0"
                    ? Number(repoCount)
                    : Math.min(Number(repoCount), Number(count)),
            ),
            `${cache}/dsp-heavy`,
            repoKey,
            process.execPath,
            fileURLToPath(new URL("./heavy-cli.ts", import.meta.url)),
            ...command,
        ],
        env,
    );
}
