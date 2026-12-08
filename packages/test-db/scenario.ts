import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Effect, type Scope } from "effect";

import { openPostgres, type TestPostgres } from "./postgres.ts";
import {
    assertTestTarget,
    quoteIdentifier,
    TestTargetError,
    withDatabase,
} from "./target.ts";
import {
    createWorkerCopy,
    disconnectSessions,
    isWorkerDatabaseName,
    lockTemplate,
    readTemplateAccess,
    workerCopyComment,
    type WorkerDatabase,
} from "./workers.ts";

export type TestScenario<E = never, R = never> = {
    /** Letters, digits and underscores. Unique per template. */
    name: string;
    /** Files or directories whose contents key the template, such as the migration journal and the builder's module. */
    sources: readonly (string | URL)[];
    /** Seeds a fresh copy of the migrated template. Close every connection it opens. */
    build: (database: WorkerDatabase) => Effect.Effect<void, E, R | Scope.Scope>;
};

function sha(value: string) {
    return createHash("sha256").update(value).digest("hex");
}

const scenarioBuildSuffix = "_b";
const scenarioTemplateByteLimit = 63 - Buffer.byteLength(scenarioBuildSuffix);
const scenarioNamePattern = /^[a-zA-Z0-9_]+$/;

const scenarioHash = <E, R>(scenario: TestScenario<E, R>) =>
    Effect.try({
        try: () => {
            const hash = createHash("sha256");
            hash.update(`${scenario.name}\0${scenario.build.toString()}\0`);
            for (const source of scenario.sources) {
                const path =
                    typeof source === "string" ? source : fileURLToPath(source);
                const files = statSync(path).isDirectory()
                    ? readdirSync(path, { recursive: true, encoding: "utf8" })
                          .filter((file) => statSync(join(path, file)).isFile())
                          .sort()
                    : [""];
                hash.update(`source\0${files.length}\0`);
                for (const file of files)
                    hash.update(`${file}\0`)
                        .update(readFileSync(join(path, file)))
                        .update("\0");
            }
            return hash.digest("hex").slice(0, 12);
        },
        catch: () =>
            new TestTargetError({
                message: `Scenario ${scenario.name} has an unreadable source`,
            }),
    });

/** `<template>_s_<scenario>_<hash>`, shortened to leave room for the `_b` build suffix. */
export function scenarioTemplateName(
    template: string,
    name: string,
    hash: string,
) {
    const prefix = `${template}_s_${name}`;
    const full = `${prefix}_${hash}`;
    if (
        Buffer.byteLength(full) <= scenarioTemplateByteLimit &&
        scenarioNamePattern.test(name)
    )
        return full;
    const suffix = `_test_${sha(prefix).slice(0, 8)}_${hash}`;
    // The target guard accepts ASCII identifiers, so each remaining character takes one byte.
    const readablePrefix = prefix.replace(/[^a-zA-Z0-9_]/gu, "_");
    const prefixBudget = scenarioTemplateByteLimit - Buffer.byteLength(suffix);
    return `${readablePrefix.slice(0, prefixBudget)}${suffix}`;
}

function scenarioLock(
    db: TestPostgres,
    mode: "lock" | "lock_shared" | "unlock_shared",
    key: string,
) {
    return db.query(
        `SELECT pg_advisory_${mode}(hashtext('dusk-test-db-scenario'), hashtext($1))`,
        [key],
    );
}

const exists = (db: TestPostgres, database: string) =>
    db
        .query("SELECT 1 FROM pg_database WHERE datname = $1", [database])
        .pipe(Effect.map(({ rows }) => rows.length > 0));

/**
 * Replace a worker database with a copy of the scenario template, building the template first when
 * it is missing. Every session on the worker database is terminated.
 */
export const restoreScenario = Effect.fnUntraced(function* <E = never, R = never>(
    scenario: TestScenario<E, R>,
    database: WorkerDatabase,
) {
    const target = yield* assertTestTarget({
        nodeEnv: process.env.NODE_ENV,
        url: database.url,
    });
    if (
        target.database !== database.name ||
        !isWorkerDatabaseName(target.database)
    )
        return yield* new TestTargetError({
            message:
                "Scenarios restore only into the worker copy their URL names",
        });
    const template = yield* assertTestTarget({
        nodeEnv: process.env.NODE_ENV,
        url: withDatabase(target.url, database.template),
    });
    if (!scenarioNamePattern.test(scenario.name))
        return yield* new TestTargetError({
            message:
                "Scenario names must contain only letters, digits, or underscores",
        });
    const worker = {
        name: target.database,
        url: target.url,
        template: template.database,
    } satisfies WorkerDatabase;
    // Hash on every restore, so an edited source rebuilds even within one process.
    const hash = yield* scenarioHash(scenario);
    const name = scenarioTemplateName(worker.template, scenario.name, hash);
    const key = `${worker.template}/${scenario.name}`;
    const maintenance = withDatabase(worker.url, "postgres");

    yield* Effect.scoped(
        Effect.gen(function* () {
            const db = yield* openPostgres(maintenance);
            yield* scenarioLock(db, "lock_shared", key);
            if (yield* exists(db, name))
                return yield* replaceWorkerDatabase(db, name, worker);
            yield* scenarioLock(db, "unlock_shared", key);
            yield* buildAndRestore(scenario, worker, name, key, maintenance);
        }),
    );
});

const replaceWorkerDatabase = Effect.fnUntraced(function* (
    db: TestPostgres,
    source: string,
    worker: WorkerDatabase,
) {
    const access = yield* readTemplateAccess(db, worker.template);
    const { rows } = yield* db.query<{ comment: string | null }>(
        "SELECT shobj_description(oid, 'pg_database') AS comment FROM pg_database WHERE datname = $1",
        [worker.name],
    );
    // A missing copy is a restore that failed after its drop.
    if (rows.length && rows[0]?.comment !== workerCopyComment)
        return yield* new TestTargetError({
            message: `${worker.name} is not a worker database copy`,
        });
    yield* db.query(
        `DROP DATABASE IF EXISTS ${quoteIdentifier(worker.name)} WITH (FORCE)`,
    );
    yield* createWorkerCopy(db, source, worker.name, access);
});

/** Build under the exclusive scenario lock and copy before releasing it, so no other version's build can drop ours first. */
const buildAndRestore = <E, R>(
    scenario: TestScenario<E, R>,
    worker: WorkerDatabase,
    name: string,
    key: string,
    maintenance: string,
) =>
    Effect.scoped(
        Effect.gen(function* () {
            const db = yield* openPostgres(maintenance);
            // Same order as worker setup: the template lock first, then the scenario.
            yield* lockTemplate(db, worker.template);
            yield* scenarioLock(db, "lock", key);
            if (!(yield* exists(db, name)))
                yield* buildTemplate(db, scenario, worker, name, key);
            yield* replaceWorkerDatabase(db, name, worker);
        }),
    );

const buildTemplate = <E, R>(
    db: TestPostgres,
    scenario: TestScenario<E, R>,
    worker: WorkerDatabase,
    name: string,
    key: string,
) =>
    Effect.gen(function* () {
        const comment = `dusk-test-db scenario ${key}`;
        const { rows: stale } = yield* db.query<{ name: string }>(
            "SELECT datname AS name FROM pg_database WHERE shobj_description(oid, 'pg_database') = $1",
            [comment],
        );
        for (const old of stale)
            yield* db.query(
                `DROP DATABASE ${quoteIdentifier(old.name)} WITH (FORCE)`,
            );

        const building = `${name}${scenarioBuildSuffix}`;
        const quoted = quoteIdentifier(building);
        // A build that crashed before its comment leaves no trace for the sweep above.
        yield* db.query(`DROP DATABASE IF EXISTS ${quoted} WITH (FORCE)`);
        yield* db.query(
            `CREATE DATABASE ${quoted} TEMPLATE ${quoteIdentifier(worker.template)}`,
        );
        yield* Effect.gen(function* () {
            yield* db.query(`COMMENT ON DATABASE ${quoted} IS '${comment}'`);
            yield* Effect.scoped(
                scenario.build({
                    name: building,
                    url: withDatabase(worker.url, building),
                    template: worker.template,
                }),
            );
            // Postgres refuses to copy a template with open sessions.
            yield* db.query(`ALTER DATABASE ${quoted} ALLOW_CONNECTIONS false`);
            yield* disconnectSessions(db, building);
            yield* db.query(
                `ALTER DATABASE ${quoted} RENAME TO ${quoteIdentifier(name)}`,
            );
        }).pipe(
            Effect.onError(() =>
                db
                    .query(`DROP DATABASE IF EXISTS ${quoted} WITH (FORCE)`)
                    .pipe(Effect.ignore),
            ),
        );
    });
