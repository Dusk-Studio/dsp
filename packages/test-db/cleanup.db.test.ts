import { randomUUID } from "node:crypto";

import { ConfigProvider, Effect, Exit, Fiber, Scope } from "effect";
import { expect, it, vi } from "vitest";

import { openPostgres } from "./postgres.ts";
import { quoteIdentifier, withDatabase } from "./target.ts";
import { readTestWorker } from "./worker.ts";
import { createWorkerDatabases, lockTemplate } from "./workers.ts";

it.each([undefined, "1"])(
    "keeps concurrent clone names short and cleans up sequential suites (%s)",
    (disposable) =>
        Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const { database } = yield* readTestWorker;
                    const admin = yield* openPostgres(
                        withDatabase(database.url, "postgres"),
                    );
                    const name = `dusk_shared_test_cleanup_${randomUUID().replaceAll("-", "")}_longe`;
                    yield* Effect.acquireRelease(
                        admin.query(
                            `CREATE DATABASE ${quoteIdentifier(name)} TEMPLATE template0`,
                        ),
                        () =>
                            admin
                                .query(
                                    `DROP DATABASE ${quoteIdentifier(name)} WITH (FORCE)`,
                                )
                                .pipe(Effect.orDie),
                    );
                    const acquired: string[] = [];
                    yield* Scope.addFinalizer(
                        yield* Scope.Scope,
                        Effect.suspend(() =>
                            Effect.forEach(
                                acquired,
                                (copy) =>
                                    admin.query(
                                        `DROP DATABASE IF EXISTS ${quoteIdentifier(copy)} WITH (FORCE)`,
                                    ),
                                { discard: true },
                            ),
                        ).pipe(Effect.orDie),
                    );
                    for (let run = 0; run < 2; run++) {
                        const scope = yield* Scope.fork(yield* Scope.Scope);
                        const groups = yield* Effect.forEach(
                            ["a", "b"],
                            (lane) =>
                                createWorkerDatabases({
                                    target: {
                                        nodeEnv: "test",
                                        url: withDatabase(database.url, name),
                                    },
                                    lane: `${"lane_".repeat(26)}${lane}`,
                                    count: 2,
                                }),
                            { concurrency: 2 },
                        ).pipe(
                            Scope.provide(scope),
                            Effect.provide(
                                ConfigProvider.layer(
                                    ConfigProvider.fromUnknown(
                                        disposable === undefined
                                            ? {}
                                            : { TEST_DB_DISPOSABLE: disposable },
                                    ),
                                ),
                            ),
                        );
                        const names = groups.flatMap((group) =>
                            group.databases.map((copy) => copy.name),
                        );
                        acquired.push(...names);
                        expect(new Set(names).size).toBe(4);
                        for (const copy of names) {
                            expect(Buffer.byteLength(copy)).toBeLessThanOrEqual(
                                40,
                            );
                            expect(
                                Buffer.byteLength(
                                    `${copy}_fresh_0123456789abcdef`,
                                ),
                            ).toBeLessThanOrEqual(63);
                        }
                        yield* Scope.close(scope, Exit.void);
                        const { rows } = yield* admin.query<{ datname: string }>(
                            "SELECT datname FROM pg_database WHERE datname = ANY($1::text[]) ORDER BY datname",
                            [acquired],
                        );
                        expect(rows.map((row) => row.datname)).toEqual(
                            disposable === "1" ? [...acquired].sort() : [],
                        );
                        if (disposable === "1")
                            expect(new Set(acquired).size).toBe(4 * (run + 1));
                    }
                }),
            ),
        ),
);

it.each(["held", "abandoned"])(
    "clones concurrent lanes after a %s template lock left connections disabled",
    (state) =>
        Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    const { database } = yield* readTestWorker;
                    const maintenance = withDatabase(database.url, "postgres");
                    const admin = yield* openPostgres(maintenance);
                    const name = `dusk_shared_test_lock_${randomUUID().slice(0, 8)}`;
                    yield* Effect.acquireRelease(
                        admin.query(
                            `CREATE DATABASE ${quoteIdentifier(name)} TEMPLATE template0`,
                        ),
                        () =>
                            admin
                                .query(
                                    `DROP DATABASE ${quoteIdentifier(name)} WITH (FORCE)`,
                                )
                                .pipe(Effect.orDie),
                    );
                    const holderScope = yield* Scope.fork(yield* Scope.Scope);
                    const holder = yield* openPostgres(maintenance).pipe(
                        Scope.provide(holderScope),
                    );
                    yield* lockTemplate(holder, name);
                    yield* holder.query(
                        `ALTER DATABASE ${quoteIdentifier(name)} ALLOW_CONNECTIONS false`,
                    );
                    if (state === "abandoned")
                        yield* Scope.close(holderScope, Exit.void);
                    const clone = (lane: string) =>
                        Effect.scoped(
                            createWorkerDatabases({
                                target: {
                                    nodeEnv: "test",
                                    url: withDatabase(database.url, name),
                                },
                                lane,
                                count: 1,
                                setup: ({ url }) =>
                                    Effect.scoped(
                                        openPostgres(url).pipe(
                                            Effect.flatMap((db) =>
                                                db.query("SELECT 1"),
                                            ),
                                            Effect.asVoid,
                                        ),
                                    ),
                            }),
                        ).pipe(
                            Effect.provide(
                                ConfigProvider.layer(
                                    ConfigProvider.fromUnknown({}),
                                ),
                            ),
                        );
                    const clones = yield* Effect.forEach(["a", "b"], clone, {
                        concurrency: 2,
                    }).pipe(Effect.forkScoped);
                    if (state === "held") {
                        yield* Effect.promise(() =>
                            vi.waitFor(
                                async () => {
                                    const { rows } = await Effect.runPromise(
                                        admin.query<{ count: number }>(
                                            "SELECT count(*)::int AS count FROM pg_locks WHERE locktype = 'advisory' AND classid = hashtext('dusk-test-db-template')::oid AND objid = hashtext($1)::oid AND NOT granted",
                                            [name],
                                        ),
                                    );
                                    expect(rows[0]?.count).toBe(2);
                                },
                                { timeout: 5000 },
                            ),
                        );
                        yield* Scope.close(holderScope, Exit.void);
                    }
                    expect((yield* Fiber.join(clones)).length).toBe(2);
                    const { rows } = yield* admin.query<{
                        datallowconn: boolean;
                    }>(
                        "SELECT datallowconn FROM pg_database WHERE datname = $1",
                        [name],
                    );
                    expect(rows).toEqual([{ datallowconn: true }]);
                }),
            ),
        ),
);
