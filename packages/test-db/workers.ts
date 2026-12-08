import { createHash } from "node:crypto";

import { Clock, Effect, Exit, Scope } from "effect";

import { openPostgres, type TestPostgres } from "./postgres.ts";
import {
    planTestTarget,
    quoteIdentifier,
    TestTargetError,
    withDatabase,
    type TestTargetInput,
} from "./target.ts";

export type WorkerDatabase = {
    name: string;
    url: string;
    /** The migrated template this database was copied from. */
    template: string;
};

export type WorkerDatabases = {
    lane: string;
    databases: WorkerDatabase[];
};

export type WorkerDatabaseOptions<E = unknown, R = never> = {
    target: TestTargetInput;
    count: number;
    lane?: string | undefined;
    /** Runs once under the template lock, before copying. Creates a missing template first. */
    setup?:
        | ((
              database: Omit<WorkerDatabase, "template">,
          ) => Effect.Effect<void, E, R>)
        | undefined;
};

type DatabaseGrant = {
    isPublic: boolean;
    roleName: string | null;
    privilege: string;
    grantable: boolean;
};

export const workerCopyComment = "dusk-test-db worker copy";

export function isWorkerDatabaseName(database: string) {
    return /^[a-zA-Z_][a-zA-Z0-9_]*_[a-zA-Z0-9_]+_w[1-9]\d*$/.test(database);
}

export const isWorkerDatabase = Effect.fnUntraced(function* (
    db: TestPostgres,
    database: string,
) {
    if (!isWorkerDatabaseName(database)) return false;
    const { rows } = yield* db.query<{ worker: boolean }>(
        `SELECT shobj_description(oid, 'pg_database') = $2 AS worker
           FROM pg_database WHERE datname = $1 AND datname = current_database()`,
        [database, workerCopyComment],
    );
    return rows[0]?.worker === true;
});

function quoteRole(role: string): string {
    return `"${role.replaceAll('"', '""')}"`;
}

function workerDatabaseName(
    template: string,
    lane: string,
    worker: number,
): string {
    const name = `${template}_${lane}_w${worker}`;
    if (Buffer.byteLength(name) <= 63) return name;
    const hash = createHash("sha256").update(name).digest("hex").slice(0, 12);
    const suffix = `_test_${hash}_w${worker}`;
    return `${name.slice(0, 63 - suffix.length)}${suffix}`;
}

const planCopies = Effect.fnUntraced(function* <E = never, R = never>(
    options: WorkerDatabaseOptions<E, R>,
) {
    const target = yield* planTestTarget(options.target);
    const lane = options.lane ?? "default";
    if (!/^[a-zA-Z0-9_]+$/.test(lane))
        return yield* new TestTargetError({
            message:
                "TEST_DB_LANE must contain only letters, digits, or underscores",
        });
    if (!Number.isSafeInteger(options.count) || options.count < 1)
        return yield* new TestTargetError({
            message: "Worker database count must be a positive integer",
        });
    return { ...target, lane, count: options.count, setup: options.setup };
});

export function lockTemplate(db: TestPostgres, name: string) {
    return db.query(
        "SELECT pg_advisory_lock(hashtext('dusk-test-db-template'), hashtext($1))",
        [name],
    );
}

export const planWorkerDatabaseGroup = Effect.fnUntraced(function* <
    E = never,
    R = never,
>(options: readonly WorkerDatabaseOptions<E, R>[]) {
    const plans = yield* Effect.forEach(options, planCopies);
    const templates = new Map<string, { database: string; url: string }>();
    const hosts = new Map<string, string>();
    for (const plan of plans) {
        const url = new URL(plan.url);
        const key = `${plan.database}/${url.port}`;
        const host = hosts.get(key);
        // Loopback aliases can reach the same server and deadlock this group.
        if (host !== undefined && host !== url.hostname)
            return yield* new TestTargetError({
                message:
                    "Duplicate template targets must use the same loopback host",
            });
        hosts.set(key, url.hostname);
        templates.set(`${plan.database}/${url.host}`, plan);
    }

    return { plans, templates };
});

/** Keep copies and lane sessions in the run scope. Template locks only cover preparation. */
export const acquireWorkerDatabaseGroup = Effect.fnUntraced(function* <
    E = never,
    R = never,
>(group: Effect.Success<ReturnType<typeof planWorkerDatabaseGroup<E, R>>>) {
    const { plans, templates } = group;
    const runScope = yield* Scope.Scope;
    const copies = yield* Scope.fork(runScope);
    let preparing = true;
    const prepare = Effect.gen(function* () {
        for (const key of [...templates.keys()].sort()) {
            const { url, database } = templates.get(key)!;
            const lock = yield* openPostgres(withDatabase(url, "postgres"));
            yield* lockTemplate(lock, database);
        }
        return yield* Effect.forEach(plans, (plan) =>
            // Hook resources close before copying. Scope here owns the DBs and lanes.
            createCopies(plan, () => preparing).pipe(Scope.provide(copies)),
        );
    }).pipe(
        // On failed setup, drop new templates while we still own their build locks.
        Effect.onExit((exit) =>
            Exit.isFailure(exit) ? Scope.close(copies, exit) : Effect.void,
        ),
        Effect.scoped,
    );
    return yield* prepare.pipe(
        Effect.onExit((exit) =>
            Effect.gen(function* () {
                preparing = false;
                if (Exit.isFailure(exit)) yield* Scope.close(copies, exit);
            }),
        ),
    );
});

export function createWorkerDatabaseGroup<E = never, R = never>(
    options: readonly WorkerDatabaseOptions<E, R>[],
) {
    return planWorkerDatabaseGroup(options).pipe(
        Effect.flatMap(acquireWorkerDatabaseGroup),
    );
}

export const createWorkerDatabases = Effect.fnUntraced(function* <
    E = never,
    R = never,
>(options: WorkerDatabaseOptions<E, R>) {
    return (yield* createWorkerDatabaseGroup([options]))[0]!;
});

const createCopies = Effect.fnUntraced(function* <E = never, R = never>(
    plan: Effect.Success<ReturnType<typeof planCopies<E, R>>>,
    preparing: () => boolean,
) {
    const { database, url, lane, setup, count } = plan;
    const db = yield* openPostgres(withDatabase(url, "postgres"));
    const { rows: locks } = yield* db.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_lock(hashtext('dusk-test-db-lane'), hashtext($1)) AS locked",
        [`${database}/${lane}`],
    );
    if (locks[0]?.locked !== true)
        return yield* new TestTargetError({
            message:
                "Another DB test run owns this template and lane; set a distinct TEST_DB_LANE",
        });
    const template = quoteIdentifier(database);
    if (setup) {
        const existing = yield* db.query(
            "SELECT 1 FROM pg_database WHERE datname = $1",
            [database],
        );
        if (!existing.rows.length) {
            yield* Effect.acquireRelease(
                db.query(`CREATE DATABASE ${template} TEMPLATE template0`),
                () =>
                    Effect.gen(function* () {
                        if (!preparing()) yield* lockTemplate(db, database);
                        yield* db.query(`DROP DATABASE ${template} WITH (FORCE)`);
                    }).pipe(Effect.orDie),
            );
        }
        yield* Effect.scoped(setup({ name: database, url }));
    }
    const names = Array.from({ length: count }, (_, i) =>
        workerDatabaseName(database, lane, i + 1),
    );
    const copiesScope = yield* Scope.Scope;
    yield* Effect.scoped(copyTemplate(db, database, names, copiesScope));
    return {
        lane,
        databases: names.map((name) => ({
            name,
            url: withDatabase(url, name),
            template: database,
        })),
    };
});

const copyTemplate = Effect.fnUntraced(function* (
    db: TestPostgres,
    database: string,
    names: readonly string[],
    copiesScope: Scope.Scope,
) {
    const template = quoteIdentifier(database);
    const access = yield* readTemplateAccess(db, database);
    if (!access.allowsConnections)
        return yield* new TestTargetError({
            message:
                "The migrated test template must exist and allow connections",
        });
    yield* Effect.acquireRelease(
        db.query(`ALTER DATABASE ${template} ALLOW_CONNECTIONS false`),
        () =>
            db
                .query(`ALTER DATABASE ${template} ALLOW_CONNECTIONS true`)
                .pipe(Effect.orDie),
    );
    yield* disconnectSessions(db, database);
    for (const name of names) {
        const copy = quoteIdentifier(name);
        yield* Effect.acquireRelease(
            createWorkerCopy(db, database, name, access),
            () =>
                db
                    .query(`DROP DATABASE IF EXISTS ${copy} WITH (FORCE)`)
                    .pipe(Effect.orDie),
        ).pipe(Scope.provide(copiesScope));
    }
});

export type TemplateAccess = {
    owner: string;
    grants: DatabaseGrant[];
    allowsConnections: boolean;
};

/** Worker copies take the template's owner and CONNECT, CREATE and TEMPORARY grants. */
export const readTemplateAccess = Effect.fnUntraced(function* (
    db: TestPostgres,
    database: string,
) {
    const { rows } = yield* db.query<{ datallowconn: boolean; owner: string }>(
        "SELECT datallowconn, pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = $1",
        [database],
    );
    const template = rows[0];
    if (template === undefined)
        return yield* new TestTargetError({
            message: "The migrated test template must exist",
        });
    const { rows: grants } = yield* db.query<DatabaseGrant>(
        `SELECT x.grantee = 0 AS "isPublic", r.rolname AS "roleName",
                x.privilege_type AS privilege, x.is_grantable AS grantable
         FROM pg_database d
         CROSS JOIN LATERAL aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) x
         LEFT JOIN pg_roles r ON r.oid = x.grantee
         WHERE d.datname = $1`,
        [database],
    );
    for (const grant of grants)
        if (
            (!grant.isPublic && !grant.roleName) ||
            !["CONNECT", "CREATE", "TEMPORARY"].includes(grant.privilege)
        )
            return yield* new TestTargetError({
                message: "Unexpected template database grant",
            });
    return {
        owner: template.owner,
        grants,
        allowsConnections: template.datallowconn,
    } satisfies TemplateAccess;
});

/** Terminate every session on a database that refuses new connections, then wait for them to leave. */
export const disconnectSessions = Effect.fnUntraced(function* (
    db: TestPostgres,
    database: string,
) {
    yield* db.query(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
        [database],
    );
    const deadline = (yield* Clock.currentTimeMillis) + 5_000;
    for (;;) {
        const { rows: sessions } = yield* db.query<{ count: number }>(
            "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = $1",
            [database],
        );
        if (sessions[0]?.count === 0) return;
        if ((yield* Clock.currentTimeMillis) >= deadline)
            return yield* new TestTargetError({
                message: `Sessions on ${database} remain connected after the disconnect deadline`,
            });
        yield* Effect.sleep(50);
    }
});

/** Copy `source` into a worker database. A failure after `CREATE DATABASE` drops the copy. */
export const createWorkerCopy = Effect.fnUntraced(function* (
    db: TestPostgres,
    source: string,
    name: string,
    access: TemplateAccess,
) {
    const copy = quoteIdentifier(name);
    const owner = quoteRole(access.owner);
    yield* db.query(
        `CREATE DATABASE ${copy} OWNER ${owner} TEMPLATE ${quoteIdentifier(source)} ALLOW_CONNECTIONS true`,
    );
    yield* Effect.gen(function* () {
        yield* db.query(`COMMENT ON DATABASE ${copy} IS '${workerCopyComment}'`);
        yield* db.query(`REVOKE ALL ON DATABASE ${copy} FROM PUBLIC, ${owner}`);
        for (const grant of access.grants) {
            const grantee =
                grant.isPublic || grant.roleName === null
                    ? "PUBLIC"
                    : quoteRole(grant.roleName);
            yield* db.query(
                `GRANT ${grant.privilege} ON DATABASE ${copy} TO ${grantee}${grant.grantable ? " WITH GRANT OPTION" : ""}`,
            );
        }
    }).pipe(
        Effect.onError(() =>
            db
                .query(`DROP DATABASE IF EXISTS ${copy} WITH (FORCE)`)
                .pipe(Effect.ignore),
        ),
    );
});
