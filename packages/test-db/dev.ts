import { Effect } from "effect";

import { openPostgres } from "./postgres.ts";
import { redisDatabaseCount } from "./redis.ts";
import { quoteIdentifier, withDatabase } from "./target.ts";
import { parseRedisTarget } from "./target.ts";
import {
    createWorkerCopy,
    disconnectSessions,
    lockTemplate,
    readTemplateAccess,
} from "./workers.ts";

/** Dev provisioning has its own target boundary; it never impersonates a test run. */
export const devDatabase = Effect.fnUntraced(function* (options: {
    url: string;
    template: string;
    name: string;
    prepare: (url: string) => Promise<void>;
}) {
    const url = new URL(options.url);
    if (
        !["postgres:", "postgresql:"].includes(url.protocol) ||
        !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
        url.search ||
        url.hash ||
        ![options.template, options.name].every(
            (name) =>
                /^[a-z][a-z0-9_]*_dev_[a-z0-9_]+$/.test(name) &&
                name.length <= 63,
        ) ||
        options.template === options.name
    )
        throw new Error(
            "Dev databases require loopback and explicit *_dev_* names",
        );
    url.port ||= "5432";
    const db = yield* openPostgres(withDatabase(url.href, "postgres"));
    const { rows } = yield* db.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_lock(hashtext('dusk-dev-db'), hashtext($1)) AS locked",
        [options.name],
    );
    if (rows[0]?.locked !== true)
        throw new Error("Dev database is already owned by a lane");
    const name = quoteIdentifier(options.name);
    const template = quoteIdentifier(options.template);
    const result = yield* Effect.acquireRelease(
        Effect.gen(function* () {
            const build = yield* openPostgres(withDatabase(url.href, "postgres"));
            yield* lockTemplate(build, options.template);
            // Only our named dev databases are replaced after an interrupted run.
            yield* build.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
            const existing = yield* build.query(
                "SELECT 1 FROM pg_database WHERE datname = $1",
                [options.template],
            );
            if (existing.rows.length === 0) {
                yield* build.query(
                    `CREATE DATABASE ${template} TEMPLATE template0`,
                );
                yield* Effect.tryPromise(() =>
                    options.prepare(withDatabase(url.href, options.template)),
                ).pipe(
                    Effect.onError(() =>
                        build
                            .query(`DROP DATABASE ${template} WITH (FORCE)`)
                            .pipe(Effect.orDie),
                    ),
                );
            }
            const access = yield* readTemplateAccess(build, options.template);
            yield* build.query(
                `ALTER DATABASE ${template} ALLOW_CONNECTIONS false`,
            );
            yield* disconnectSessions(build, options.template);
            yield* createWorkerCopy(
                build,
                options.template,
                options.name,
                access,
                "dusk-dev-stack lane",
            );
            return withDatabase(url.href, options.name);
        }).pipe(Effect.scoped),
        () =>
            db
                .query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
                .pipe(Effect.orDie),
    );
    return result;
});

export const devRedisCapacity = Effect.fnUntraced(function* (url: string) {
    const target = yield* parseRedisTarget(url);
    return { base: target.index, count: yield* redisDatabaseCount(target) };
});
