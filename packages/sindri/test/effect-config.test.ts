import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vitest";

import { toolFixture } from "./tool-fixture.ts";

it.live(
    "the editor and the gate enforce the mounted preset, including its UI and test boundaries",
    () =>
        Effect.gen(function* () {
            const {
                fs,
                path: { resolve, join },
                cwd,
                run,
            } = yield* toolFixture("sindri-effect-");
            const root = resolve(import.meta.dirname, "../../..");
            const mount = "packages/dusk-shared/packages/sindri";
            yield* fs.makeDirectory(join(cwd, mount), { recursive: true });
            yield* fs.copyFile(
                join(root, "packages/sindri/tsconfig.effect.json"),
                join(cwd, mount, "tsconfig.effect.json"),
            );
            yield* fs.symlink(
                join(root, "node_modules"),
                join(cwd, "node_modules"),
            );
            yield* fs.writeFileString(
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
            yield* fs.makeDirectory(join(cwd, "apps/web"), { recursive: true });
            const readClock =
                'import { Effect } from "effect";\nDate.now();\nexport const clock = Effect.gen(function* () { return Date.now() });';
            yield* fs.writeFileString(join(cwd, "server.ts"), readClock);
            yield* fs.writeFileString(join(cwd, "apps/web/view.ts"), readClock);
            yield* fs.writeFileString(
                join(cwd, "apps/web/view.test.ts"),
                'import { Effect } from "effect";\nexport const read = () => Effect.gen(function* () { return JSON.parse(yield* Effect.succeed("1")); });',
            );
            const args = ["--noEmit", "--pretty", "false"];
            const cli = yield* run(join(root, "node_modules/.bin/effect-tsgo"), [
                "tsrs",
                ...args,
            ]);
            const editor = yield* run(join(root, ".vscode/tsdk/tsgo"), args);
            expect(cli.status, cli.stderr).toBe(2);
            expect(editor.status, editor.stderr).toBe(cli.status);
            expect(editor.stdout).toBe(cli.stdout);
            expect(cli.stdout.trim().split("\n")).toEqual([
                expect.stringMatching(
                    /^apps\/web\/view.ts\(3,.*error TS.*effect\(globalDateInEffect\)/,
                ),
                expect.stringMatching(
                    /^server.ts\(2,.*error TS.*effect\(globalDate\)/,
                ),
                expect.stringMatching(
                    /^server.ts\(3,.*error TS.*effect\(globalDateInEffect\)/,
                ),
            ]);
        }).pipe(Effect.provide(NodeServices.layer)),
);
