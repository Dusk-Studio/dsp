#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { execve } from "node:process";

import { enterHeavySlot } from "./heavy.ts";

const command = process.argv.slice(2);
if (command.length === 0) {
    console.error("Usage: dsp-heavy <cmd> [args…]");
    process.exit(2);
}
function supervise(command: string[]) {
    const [executable, ...args] = command;
    if (executable === undefined) process.exit(2);
    // spawn inherits only stdin/stdout/stderr, so descendants cannot retain the lock.
    const child = spawn(executable, args, { stdio: "inherit" });
    const signals: NodeJS.Signals[] = [
        "SIGINT",
        "SIGTERM",
        "SIGHUP",
        "SIGQUIT",
        "SIGUSR1",
        "SIGUSR2",
    ];
    const handlers = signals.map((signal) => {
        const forward = () => {
            child.kill(signal);
        };
        process.on(signal, forward);
        return { signal, forward };
    });
    child.once("error", (error) => {
        console.error(error.message);
        process.exit("code" in error && error.code === "ENOENT" ? 127 : 126);
    });
    child.once("exit", (code, signal) => {
        for (const { signal, forward } of handlers) process.off(signal, forward);
        if (signal !== null) process.kill(process.pid, signal);
        else process.exit(code ?? 2);
    });
}

if (process.env.DSP_HEAVY_SUPERVISE === "1") {
    delete process.env.DSP_HEAVY_SUPERVISE;
    supervise(command);
} else {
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
}
