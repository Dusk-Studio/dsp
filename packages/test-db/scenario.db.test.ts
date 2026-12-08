import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { Client, Pool } from "pg";
import { afterAll, expect, it } from "vitest";

import { restoreScenario, type TestScenario } from "./index.ts";
import { openPostgres, type TestPostgresError } from "./postgres.ts";
import { withDatabase } from "./target.ts";
import { readTestWorker } from "./worker.ts";
import { workerCopyComment, type WorkerDatabase } from "./workers.ts";

const sourceDir = mkdtempSync(join(tmpdir(), "dusk-scenario-"));
afterAll(() => rmSync(sourceDir, { recursive: true, force: true }));

/** A fresh source file gives each scenario a hash no earlier run has built. */
function scenario(builds: { count: number }, rows = 3) {
    const source = join(sourceDir, `${randomUUID()}.ts`);
    writeFileSync(source, randomUUID());
    const name = `t${randomUUID().slice(0, 8)}`;
    const define = (): TestScenario<TestPostgresError> => ({
        name,
        sources: [source],
        build: (database) =>
            Effect.gen(function* () {
                builds.count++;
                const db = yield* openPostgres(database.url);
                yield* db.query(
                    "INSERT INTO public.items (name) SELECT 'seed-' || n FROM generate_series(1, $1) n",
                    [rows],
                );
                // A builder that leaks a session must not leave it on the template.
                const leaked = new Client({ connectionString: database.url });
                leaked.on("error", () => {});
                yield* Effect.promise(() => leaked.connect());
            }),
    });
    return { source, define };
}

const admin = Effect.gen(function* () {
    const { database } = yield* readTestWorker;
    return yield* openPostgres(withDatabase(database.url, "postgres"));
});

/**
 * A scratch migrated template. The other test file holds sessions on the shared template, and
 * Postgres refuses to copy a template with sessions.
 */
const scratchTemplate = Effect.fnUntraced(function* () {
    const { database } = yield* readTestWorker;
    const name = `dusk_shared_test_scn${randomUUID().slice(0, 8)}`;
    const db = yield* admin;
    yield* Effect.acquireRelease(
        db.query(`CREATE DATABASE "${name}" TEMPLATE template0`),
        () =>
            Effect.gen(function* () {
                const { rows } = yield* db.query<{ name: string }>(
                    `SELECT datname AS name FROM pg_database
                      WHERE shobj_description(oid, 'pg_database') LIKE $1`,
                    [`dusk-test-db scenario ${name}/%`],
                );
                for (const row of rows)
                    yield* db.query(`DROP DATABASE "${row.name}" WITH (FORCE)`);
                yield* db.query(`DROP DATABASE "${name}" WITH (FORCE)`);
            }).pipe(Effect.orDie),
    );
    const url = withDatabase(database.url, name);
    yield* Effect.scoped(
        openPostgres(url).pipe(
            Effect.flatMap((migrate) =>
                migrate.query(
                    "CREATE TABLE public.items (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL)",
                ),
            ),
        ),
    );
    return name;
});

/** A scratch worker copy, so restores never touch the copies other test files use. */
const scratchWorker = Effect.fnUntraced(function* (template: string) {
    const { database } = yield* readTestWorker;
    const name = `${template}_${randomUUID().slice(0, 4)}_w1`;
    const db = yield* admin;
    yield* Effect.acquireRelease(
        db.query(`CREATE DATABASE "${name}" TEMPLATE template0`),
        () =>
            db
                .query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
                .pipe(Effect.orDie),
    );
    yield* db.query(`COMMENT ON DATABASE "${name}" IS '${workerCopyComment}'`);
    return {
        name,
        url: withDatabase(database.url, name),
        template,
    } satisfies WorkerDatabase;
});

const scenarioTemplates = Effect.fnUntraced(function* (
    template: string,
    name: string,
) {
    const db = yield* admin;
    const { rows } = yield* db.query<{ name: string; allow: boolean }>(
        `SELECT datname AS name, datallowconn AS allow FROM pg_database
          WHERE shobj_description(oid, 'pg_database') = $1`,
        [`dusk-test-db scenario ${template}/${name}`],
    );
    return rows;
});

const itemNames = Effect.fnUntraced(function* (url: string) {
    const db = yield* openPostgres(url);
    const { rows } = yield* db.query<{ name: string }>(
        "SELECT name FROM public.items ORDER BY id",
    );
    return rows.map(({ name }) => name);
});

it("builds a scenario once and restores it over local changes", () =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const builds = { count: 0 };
                const world = scenario(builds).define();
                const worker = yield* scratchWorker(yield* scratchTemplate());

                yield* restoreScenario(world, worker);
                expect(yield* itemNames(worker.url)).toEqual([
                    "seed-1",
                    "seed-2",
                    "seed-3",
                ]);
                const db = yield* openPostgres(worker.url);
                yield* db.query(
                    "INSERT INTO public.items (name) VALUES ('local')",
                );
                yield* db.query("DELETE FROM public.items WHERE name = 'seed-1'");

                yield* restoreScenario(world, worker);
                expect(builds.count).toBe(1);
                expect(yield* itemNames(worker.url)).toEqual([
                    "seed-1",
                    "seed-2",
                    "seed-3",
                ]);
                // Identity sequences come from the scenario, so the next row follows the seed.
                const after = yield* openPostgres(worker.url);
                expect(
                    (yield* after.query(
                        "INSERT INTO public.items (name) VALUES ('next') RETURNING id",
                    )).rows,
                ).toEqual([{ id: 4 }]);
                const templates = yield* scenarioTemplates(
                    worker.template,
                    world.name,
                );
                expect(templates).toEqual([
                    { name: expect.stringContaining(world.name), allow: false },
                ]);
                const admin = yield* openPostgres(
                    withDatabase(worker.url, "postgres"),
                );
                expect(
                    (yield* admin.query(
                        "SELECT shobj_description(oid, 'pg_database') AS comment FROM pg_database WHERE datname = $1",
                        [worker.name],
                    )).rows,
                ).toEqual([{ comment: workerCopyComment }]);
            }),
        ),
    ));

it("rebuilds when a source changes and drops the old template", () =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const builds = { count: 0 };
                const { source, define } = scenario(builds);
                const worker = yield* scratchWorker(yield* scratchTemplate());
                const first = define();
                yield* restoreScenario(first, worker);
                const [before] = yield* scenarioTemplates(
                    worker.template,
                    first.name,
                );

                writeFileSync(source, randomUUID());
                yield* restoreScenario(first, worker);

                expect(builds.count).toBe(2);
                const after = yield* scenarioTemplates(
                    worker.template,
                    first.name,
                );
                expect(after).toHaveLength(1);
                expect(after[0]?.name).not.toBe(before?.name);
            }),
        ),
    ));

it("restores under a pool with live connections, which reconnects afterwards", () =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const world = scenario({ count: 0 }).define();
                const worker = yield* scratchWorker(yield* scratchTemplate());
                yield* restoreScenario(world, worker);
                const pool = yield* Effect.acquireRelease(
                    Effect.sync(() => {
                        const pool = new Pool({
                            connectionString: worker.url,
                            max: 3,
                        });
                        pool.on("error", () => {});
                        return pool;
                    }),
                    (pool) => Effect.promise(() => pool.end()),
                );
                const insert = () =>
                    pool.query(
                        "INSERT INTO public.items (name) VALUES ('pooled')",
                    );
                yield* Effect.promise(() =>
                    Promise.all([insert(), insert(), insert()]),
                );
                expect(pool.totalCount).toBe(3);

                yield* restoreScenario(world, worker);

                const { rows } = yield* Effect.promise(() =>
                    pool.query<{ count: number }>(
                        "SELECT count(*)::int AS count FROM public.items",
                    ),
                );
                expect(rows).toEqual([{ count: 3 }]);
                // Two pooled sessions still commit and block each other normally.
                const holder = yield* Effect.promise(() => pool.connect());
                yield* Effect.promise(() =>
                    holder.query(
                        "BEGIN; UPDATE public.items SET name = 'held' WHERE id = 1",
                    ),
                );
                const blocked = yield* Effect.promise(() =>
                    pool
                        .query(
                            "SET lock_timeout = 100; UPDATE public.items SET name = 'x' WHERE id = 1",
                        )
                        .then(
                            () => "updated",
                            (error: { code?: string }) => error.code,
                        ),
                );
                expect(blocked).toBe("55P03");
                yield* Effect.promise(() => holder.query("COMMIT"));
                holder.release();
                expect(yield* itemNames(worker.url)).toEqual([
                    "held",
                    "seed-2",
                    "seed-3",
                ]);
            }),
        ),
    ));

it("builds once when two workers restore the same scenario concurrently", () =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const builds = { count: 0 };
                const world = scenario(builds, 2).define();
                const template = yield* scratchTemplate();
                const [a, b] = yield* Effect.all([
                    scratchWorker(template),
                    scratchWorker(template),
                ]);
                yield* Effect.all(
                    [restoreScenario(world, a), restoreScenario(world, b)],
                    { concurrency: "unbounded" },
                );
                expect(builds.count).toBe(1);
                expect(yield* itemNames(a.url)).toEqual(["seed-1", "seed-2"]);
                expect(yield* itemNames(b.url)).toEqual(["seed-1", "seed-2"]);
            }),
        ),
    ));

it("refuses a worker descriptor whose name differs from its URL", () =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const builds = { count: 0 };
                const world = scenario(builds).define();
                const template = yield* scratchTemplate();
                const [a, b] = yield* Effect.all([
                    scratchWorker(template),
                    scratchWorker(template),
                ]);
                const error = yield* restoreScenario(world, {
                    ...a,
                    name: b.name,
                }).pipe(Effect.flip);
                expect(error).toMatchObject({ _tag: "TestTargetError" });
                expect(builds.count).toBe(0);
            }),
        ),
    ));
