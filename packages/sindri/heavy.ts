import { homedir } from "node:os";
import { execve } from "node:process";
import { fileURLToPath } from "node:url";

// Blocking flock children share the wrapper's descriptors so wait -n can select
// whichever slot frees first. The command never inherits the winning descriptor.
export function enterHeavySlot(command: string[]): void {
    if (process.env.DSP_HEAVY_ACTIVE === "1") return;
    const configured = process.env.DSP_HEAVY_SLOTS;
    const count = configured || (process.env.CI === "true" ? "0" : "3");
    if (!/^(0|[1-9]\d*)$/.test(count) || !Number.isSafeInteger(Number(count)))
        throw new Error(
            "DSP_HEAVY_SLOTS must be 0 (unlimited) or a positive integer",
        );
    if (count === "0") return;
    const cache = process.env.XDG_CACHE_HOME || `${homedir()}/.cache`;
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
            count,
            `${cache}/dsp-heavy`,
            process.execPath,
            fileURLToPath(new URL("./heavy-cli.ts", import.meta.url)),
            ...command,
        ],
        env,
    );
}
