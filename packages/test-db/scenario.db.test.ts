import { randomUUID } from "node:crypto";

import { Deferred, Effect, Fiber } from "effect";
import { expect, it } from "vitest";

import { scenario as defineScenario, restoreScenario } from "./index.ts";
import { openPostgres } from "./postgres.ts";
import { withDatabase } from "./target.ts";
import { readTestWorker } from "./worker.ts";
import { workerCopyComment, type WorkerDatabase } from "./workers.ts";

function scenario(builds: { count: number }, rows = 3) {
    const name = `t${randomUUID().slice(0, 8)}`;
    return {
        define: (key = randomUUID()) =>
            defineScenario(
                name,
                (database) =>
                    Effect.gen(function* () {
                        builds.count++;
                        const db = yield* openPostgres(database.url);
                        yield* db.query(
                            "INSERT INTO public.items (name) SELECT 'seed-' || n FROM generate_series(1, $1) n",
                            [rows],
                        );
                    }),
                { key },
            ),
    };
}

const admin = Effect.gen(function* () {
    const { database } = yield* readTestWorker;
    return yield* openPostgres(withDatabase(database.url, "postgres"));
});

/** Scratch templates isolate cache cleanup from other files and runs. */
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

const itemNames = (url: string) =>
    Effect.scoped(
        Effect.gen(function* () {
            const db = yield* openPostgres(url);
            const { rows } = yield* db.query<{ name: string }>(
                "SELECT name FROM public.items ORDER BY id",
            );
            return rows.map(({ name }) => name);
        }),
    );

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
                yield* Effect.scoped(
                    Effect.gen(function* () {
                        const db = yield* openPostgres(worker.url);
                        yield* db.query(
                            "INSERT INTO public.items (name) VALUES ('local')",
                        );
                        yield* db.query(
                            "DELETE FROM public.items WHERE name = 'seed-1'",
                        );
                    }),
                );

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

it("caches each caller key without rebuilding an earlier hash", () =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const builds = { count: 0 };
                const { define } = scenario(builds);
                const worker = yield* scratchWorker(yield* scratchTemplate());
                const first = define();
                yield* restoreScenario(first, worker);
                const [before] = yield* scenarioTemplates(
                    worker.template,
                    first.name,
                );

                yield* restoreScenario(define(), worker);

                expect(builds.count).toBe(2);
                const after = yield* scenarioTemplates(
                    worker.template,
                    first.name,
                );
                expect(after).toHaveLength(2);
                expect(after.map((row) => row.name)).toContain(before?.name);
                yield* restoreScenario(first, worker);
                expect(builds.count).toBe(2);
            }),
        ),
    ));

it("restores a cached fingerprint while another fingerprint builds", () =>
    Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const builds = { count: 0 };
                const warm = scenario(builds).define();
                const template = yield* scratchTemplate();
                const a = yield* scratchWorker(template);
                const b = yield* scratchWorker(template);
                yield* restoreScenario(warm, b);

                const started = yield* Deferred.make<void>();
                const release = yield* Deferred.make<void>();
                const cold = defineScenario(
                    warm.name,
                    () =>
                        Effect.gen(function* () {
                            yield* Deferred.succeed(started, undefined);
                            yield* Deferred.await(release);
                        }),
                    { key: "cold" },
                );
                const building = yield* restoreScenario(cold, a).pipe(
                    Effect.forkScoped,
                );
                yield* Deferred.await(started);
                yield* restoreScenario(warm, b).pipe(
                    Effect.timeout("3 seconds"),
                    Effect.ensuring(Deferred.succeed(release, undefined)),
                );
                expect(yield* itemNames(b.url)).toEqual([
                    "seed-1",
                    "seed-2",
                    "seed-3",
                ]);
                expect(builds.count).toBe(1);
                yield* Fiber.join(building);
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
