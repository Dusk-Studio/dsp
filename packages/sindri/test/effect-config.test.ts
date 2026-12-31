import { spawnSync } from "node:child_process";
import {
    copyFileSync,
    mkdirSync,
    mkdtempDisposableSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { expect, test } from "vitest";

test("the editor and the gate enforce the mounted preset, including its UI and test boundaries", () => {
    using fixture = mkdtempDisposableSync(join(tmpdir(), "sindri-effect-"));
    const cwd = fixture.path;
    const root = resolve(import.meta.dirname, "../../..");
    const mount = "packages/dusk-shared/packages/sindri";
    mkdirSync(join(cwd, mount), { recursive: true });
    copyFileSync(
        join(root, "packages/sindri/tsconfig.effect.json"),
        join(cwd, mount, "tsconfig.effect.json"),
    );
    symlinkSync(join(root, "node_modules"), join(cwd, "node_modules"), "dir");
    writeFileSync(
        join(cwd, "tsconfig.json"),
        JSON.stringify({
            extends: ["./" + mount + "/tsconfig.effect.json"],
            compilerOptions: {
                skipLibCheck: true,
                module: "NodeNext",
                strict: true,
            },
        }),
    );
    mkdirSync(join(cwd, "apps/web"), { recursive: true });
    const readClock =
        'import { Effect } from "effect";\nDate.now();\nexport const clock = Effect.gen(function* () { return Date.now() });';
    writeFileSync(join(cwd, "server.ts"), readClock);
    writeFileSync(join(cwd, "apps/web/view.ts"), readClock);
    writeFileSync(
        join(cwd, "apps/web/view.test.ts"),
        'import { Effect } from "effect";\nexport const read = () => Effect.gen(function* () { return JSON.parse(yield* Effect.succeed("1")); });',
    );
    const args = ["--noEmit", "--pretty", "false"];
    const cli = spawnSync(
        join(root, "node_modules/.bin/effect-tsgo"),
        ["tsrs", ...args],
        { cwd, encoding: "utf8" },
    );
    const editor = spawnSync(join(root, ".vscode/tsdk/tsgo"), args, {
        cwd,
        encoding: "utf8",
    });
    expect(cli.status, cli.stderr).toBe(2);
    expect(editor.status, editor.stderr).toBe(cli.status);
    expect(editor.stdout).toBe(cli.stdout);
    expect(cli.stdout.trim().split("\n")).toEqual([
        expect.stringMatching(
            /^apps\/web\/view.ts\(3,.*error TS.*effect\(globalDateInEffect\)/,
        ),
        expect.stringMatching(/^server.ts\(2,.*error TS.*effect\(globalDate\)/),
        expect.stringMatching(
            /^server.ts\(3,.*error TS.*effect\(globalDateInEffect\)/,
        ),
    ]);
});
