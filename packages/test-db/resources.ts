import { Cause, Effect, Exit, Scope } from "effect";

import { openPostgres } from "./postgres.ts";
import { redisCommands, redisDatabaseCount } from "./redis.ts";
import { TestTargetError, withDatabase } from "./target.ts";
import {
    acquireWorkerDatabaseGroup,
    planWorkerDatabaseGroup,
    type WorkerDatabase,
    type WorkerDatabaseOptions,
} from "./workers.ts";

export type TestResourceWorker = {
    database: WorkerDatabase;
    databases: Record<string, WorkerDatabase>;
    redis?: { url: string; index: number };
};

export type TestResourcesOptions<E = unknown, R = never> = WorkerDatabaseOptions<
    E,
    R
> & {
    databases?: Record<
        string,
        Pick<WorkerDatabaseOptions<E, R>, "target" | "setup">
    >;
};

export type TestResources = {
    lane: string;
    workers: TestResourceWorker[];
};

/** Claim worker databases and optional Redis indexes in the runner's run scope. */
export const createTestResources = Effect.fnUntraced(function* <
    E = never,
    R = never,
>(options: TestResourcesOptions<E, R>) {
    const entries = Object.entries(options.databases ?? {});
    const group = yield* planWorkerDatabaseGroup([
        ...entries.map(([, definition]) => ({
            ...definition,
            count: options.count,
            lane: options.lane,
        })),
        options,
    ]);
    const { url: databaseUrl, redis } = group.plans.at(-1)!;
    // Check Redis only after validating every target, lane and count.
    const total = redis === undefined ? 0 : yield* redisDatabaseCount(redis);
    const scope = yield* Scope.Scope;
    const resources = yield* Scope.fork(scope);
    return yield* Effect.gen(function* () {
        const copies = yield* acquireWorkerDatabaseGroup(group);
        const main = copies.at(-1)!;
        const workers: TestResourceWorker[] = main.databases.map(
            (database, i) => ({
                database,
                databases: Object.fromEntries(
                    entries.map(([name], index) => [
                        name,
                        copies[index]!.databases[i]!,
                    ]),
                ),
            }),
        );
        if (redis !== undefined) {
            const claims = yield* openPostgres(
                withDatabase(databaseUrl, "postgres"),
            );
            const reserved: NonNullable<TestResourceWorker["redis"]>[] = [];
            for (
                let index = redis.index;
                index < total && reserved.length < options.count;
                index++
            ) {
                const url = withDatabase(redis.url.href, String(index));
                const flush = redisCommands(url, [["FLUSHDB"]]);
                // Flush before releasing the claim session, even after partial allocation.
                const locked = yield* Effect.acquireRelease(
                    claims
                        .query<{ locked: boolean }>(
                            "SELECT pg_try_advisory_lock(hashtext('dusk-test-redis'), $1) AS locked",
                            [index],
                        )
                        .pipe(Effect.map(({ rows }) => rows[0]?.locked === true)),
                    (locked) => (locked ? flush.pipe(Effect.orDie) : Effect.void),
                );
                if (locked) reserved.push({ url, index });
            }
            if (reserved.length !== options.count)
                return yield* new TestTargetError({
                    message: `Only ${reserved.length} of ${options.count} Redis databases are free`,
                });
            // Clear stale keys from a crashed run before publishing each worker URL.
            yield* Effect.forEach(
                reserved,
                ({ url }) => redisCommands(url, [["FLUSHDB"]]),
                {
                    concurrency: 4,
                    discard: true,
                },
            );
            workers.forEach((worker, i) => {
                worker.redis = reserved[i]!;
            });
        }
        return { lane: main.lane, workers } satisfies TestResources;
    }).pipe(
        Scope.provide(resources),
        Effect.onExit((exit) =>
            Exit.isFailure(exit) ? Scope.close(resources, exit) : Effect.void,
        ),
    );
});

/** Preserve setup and release failures together at Promise-based runner hooks. */
export function testResourceCause(cause: Cause.Cause<unknown>): unknown {
    if (cause.reasons.length <= 1) return Cause.squash(cause);
    return new AggregateError(
        cause.reasons.map((reason) => Cause.squash(Cause.fromReasons([reason]))),
        "Test resource lifecycle failed",
    );
}
