#!/usr/bin/env bun
import { execve } from "node:process";

import { enterHeavySlot } from "./heavy.ts";

const command = process.argv.slice(2);
if (command.length === 0) {
    console.error("Usage: dsp-heavy <cmd> [args…]");
    process.exit(2);
}
try {
    enterHeavySlot(command);
    // Even an unlimited or nested invocation replaces itself with the command.
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env))
        if (value !== undefined) env[key] = value;
    if (execve === undefined)
        throw new Error("dsp-heavy requires process.execve support");
    execve(
        "/bin/bash",
        ["bash", "-c", 'exec "$@"', "dsp-heavy", ...command],
        env,
    );
} catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
}
