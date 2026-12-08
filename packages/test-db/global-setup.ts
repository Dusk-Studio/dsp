import { Config, ConfigProvider, Effect, Exit, Option, Scope } from "effect";
import type { TestProject, Vitest } from "vitest/node";

import {
    createTestResources,
    testResourceCause,
    type TestResourceWorker,
} from "./resources.ts";
import { targetFromEnv, TestTargetError } from "./target.ts";

declare module "vitest" {
    interface ProvidedContext {
        duskTestResources: Record<string, TestResourceWorker>;
    }
}

export default async function setup(
    project: Pick<TestProject, "provide"> & {
        config: Pick<TestProject["config"], "maxWorkers">;
        vitest: { state: Pick<Vitest["state"], "catchError"> };
    },
): Promise<() => Promise<void>> {
    const fail = (cause: unknown, label: string): never => {
        const error = new Error(label, { cause });
        project.vitest.state.catchError(error, label);
        process.exitCode = 1;
        throw error;
    };
    const scope = Scope.makeUnsafe();
    const setupDatabases = Effect.gen(function* () {
        const count = project.config.maxWorkers;
        if (!Number.isSafeInteger(count) || count < 1)
            return yield* new TestTargetError({
                message: "DB tests require a positive resolved maxWorkers",
            });
        const target = yield* targetFromEnv;
        const lane = Option.getOrUndefined(
            yield* Config.option(Config.String("TEST_DB_LANE")),
        );
        const { workers } = yield* createTestResources({ target, lane, count });
        project.provide(
            "duskTestResources",
            Object.fromEntries(
                workers.map((worker, i) => [String(i + 1), worker]),
            ),
        );
    }).pipe(
        Scope.provide(scope),
        Effect.provide(
            ConfigProvider.layer(
                ConfigProvider.fromEnv({ preserveEmptyStrings: true }),
            ),
        ),
        Effect.onExit((exit) =>
            Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void,
        ),
    );
    const started = await Effect.runPromiseExit(setupDatabases);
    if (Exit.isFailure(started))
        return fail(testResourceCause(started.cause), "Global Setup Error");
    return async () => {
        const closed = await Effect.runPromiseExit(Scope.close(scope, Exit.void));
        if (Exit.isFailure(closed))
            fail(testResourceCause(closed.cause), "Global Teardown Error");
    };
}
