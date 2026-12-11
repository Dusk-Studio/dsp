import { createHash } from "node:crypto";

import { Effect, type Scope } from "effect";

import { openPostgres, type TestPostgres } from "./postgres.ts";
import {
    replaceWorkerDatabase,
    requireNoSessions,
    validateWorker,
} from "./reset.ts";
import { quoteIdentifier, TestTargetError, withDatabase } from "./target.ts";
import { lockTemplate, type WorkerDatabase } from "./workers.ts";

export type TestScenario<E = never, R = never> = {
    /** Letters, digits and underscores. Unique per template. */
    name: string;
    /** Caller-owned migration and build fingerprint. */
    key: string;
    /** Seeds a fresh copy of the migrated template. Close every connection it opens. */
    build: (database: WorkerDatabase) => Effect.Effect<void, E, R | Scope.Scope>;
};

function sha(value: string) {
    return createHash("sha256").update(value).digest("hex");
}

const scenarioBuildSuffix = "_b";
const scenarioTemplateByteLimit = 63 - Buffer.byteLength(scenarioBuildSuffix);
const scenarioNamePattern = /^[a-zA-Z0-9_]+$/;

/** Define a cached seeded template. Include every seed and migration input in key. */
export function scenario<E = never, R = never>(
    name: string,
    build: TestScenario<E, R>["build"],
    options: { key: string },
): TestScenario<E, R> {
    return { name, build, key: options.key };
}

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

/** Restore a seeded template, building it under a maintenance-session lock when absent. */
export const restoreScenario = Effect.fnUntraced(function* <E = never, R = never>(
    scenario: TestScenario<E, R>,
    database: WorkerDatabase,
) {
    const worker = yield* validateWorker(database);
    if (!scenarioNamePattern.test(scenario.name))
        return yield* new TestTargetError({
            message:
                "Scenario names must contain only letters, digits, or underscores",
        });
    const hash = sha(`${scenario.name}\0${scenario.key}`).slice(0, 12);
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

/** Serialize builders on the maintenance session, then restore before releasing its locks. */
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
        const building = `${name}${scenarioBuildSuffix}`;
        const quoted = quoteIdentifier(building);
        // A crashed build can leave this partial copy even before it receives a comment.
        yield* db.query(`DROP DATABASE IF EXISTS ${quoted} WITH (FORCE)`);
        yield* db.query(
            `CREATE DATABASE ${quoted} TEMPLATE ${quoteIdentifier(worker.template)} STRATEGY file_copy`,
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
            // Scoped builder resources must close before the database becomes a template.
            yield* db.query(`ALTER DATABASE ${quoted} ALLOW_CONNECTIONS false`);
            yield* requireNoSessions(db, building);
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
