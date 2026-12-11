import { spawn } from "node:child_process";

// The IPC channel closes even if the supervisor is killed. Keep this group leader
// alive until its command exits so descendants cannot outlive the lane owner.
const [command, ...args] = process.argv.slice(2);
if (!command || !process.connected)
    throw new Error("Dev process needs its supervisor");
const stop = () => {
    process.kill(-process.pid, "SIGKILL");
};
process.on("disconnect", stop);
const child = spawn(command, args, { stdio: "inherit" });
child.once("error", stop);
child.once("exit", stop);
