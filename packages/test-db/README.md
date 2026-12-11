# Test database helpers

`@dusk/test-db` gives each Vitest worker its own copy of a migrated Postgres template and, optionally, its own Redis database. It also resets tables between tests, restores seeded scenario templates and counts queries. Products own migrations, seeds, settings and Redis configuration.

Add it as a `workspace:*` development dependency.

| Entry point                  | What it is                                                            |
| ---------------------------- | --------------------------------------------------------------------- |
| `@dusk/test-db`              | Reset, scenarios, worker copies, resource claims, Redis, query counts |
| `@dusk/test-db/vitest`       | `dbPreset`, `unitPreset` and `externalPreset` config data             |
| `@dusk/test-db/global-setup` | The global setup `dbPreset` runs                                      |
| `@dusk/test-db/setup`        | The per-worker setup file `dbPreset` runs                             |
| `@dusk/test-db/worker`       | `TestWorker` service and `workerLayer`                                |

## Environment

- `NODE_ENV=test`.
- `TEST_DATABASE_URL`: the migrated template. It must be a loopback `postgres://` or `postgresql://` URL with no query or fragment, naming a database whose name has a `test` segment, such as `app_test`. Its role owns the template, can create and drop databases, and can signal sessions on the template and its worker copies. Grant `pg_signal_backend` if test clients use other non-superuser roles. Postgres may hide query text and state for other roles unless the reset role has `pg_read_all_stats`.
- `REDIS_URL`: optional. A plaintext `redis://` loopback URL with a database index above zero. Point it at a Redis instance used only for tests, because setup flushes every database it claims.
- `TEST_DB_DISPOSABLE`: optional. Set exactly `1` only when the entire Postgres server is discarded after the run. Worker teardown skips clone drops; sessions and advisory locks still close. The reusable CI workflow sets it to `1` for its Postgres service container (`postgres: true`). Leave it unset for shared local Postgres so clones do not accumulate. No environment detection is used. If tests run through Turbo strict env mode, include `TEST_DB_DISPOSABLE` in the test task's `env` list so it reaches the harness.
- `TEST_DB_LANE`: optional. Letters, digits and underscores. Give each concurrent run that shares a template a distinct lane.

A target that breaks these rules fails with `TestTargetError` before any connection opens.

## Vitest wiring

Migrate the template once, then run Vitest with:

```ts
import { dbPreset } from "@dusk/test-db/vitest";
import { mergeConfig } from "vitest/config";

export default mergeConfig(dbPreset, {
    test: { setupFiles: ["./test/setup.ts"] },
});
```

`dbPreset` runs `*.db.test.ts` files in forked workers with 30-second timeouts. Its global setup copies the template once per worker. Its setup file then points `TEST_DATABASE_URL` and `DATABASE_URL` at the worker's copy, and `REDIS_URL` at the worker's Redis database. Load product settings in a later setup file or in the tests. Effect tests can provide `workerLayer` and yield `TestWorker` for the worker's descriptors.

Worker copies are named `<template>_<lane or default>_w<VITEST_POOL_ID>`, shortened to at most 40 bytes with a readable prefix and a 12-hex-character hash of the full name when needed. This leaves 23 bytes for consumer suffixes such as `_fresh_<16 hex>`; keep derived names within Postgres's 63-byte limit. Teardown drops them through one group finalizer, with at most four drops at once, each on its own session. Every acquired clone gets a drop attempt even if another drop fails. `TEST_DB_DISPOSABLE=1` skips these drops and adds a unique run suffix to the lane in clone names, so sequential suites can share a template without name collisions. Setup or teardown failure enters Vitest's error state as "Global Setup Error" or "Global Teardown Error" and exits nonzero. Concurrent lanes wait for the template advisory lock on a maintenance session before toggling connections and cloning. On lock acquisition, setup repairs a template left with connections disabled by a killed run, before running setup hooks. The lock releases when its session disconnects. After a killed local run, drop its worker copies before retrying the same lane.

At teardown, test-db logs clone and drop counts and elapsed milliseconds per database, plus cleanup wall time or the explicit skip reason. The Vitest setup logs reset counts and elapsed milliseconds per test file at its teardown. Failed operations also count toward elapsed time. Timing logs contain no connection URLs or SQL.

`unitPreset` runs `*.test.ts` and excludes DB and external tests. `externalPreset` runs `*.external.test.ts` with a 30-second timeout.

## Reset between tests

```ts
import { resetTestDb } from "@dusk/test-db";
import { Effect } from "effect";
import { beforeEach } from "vitest";

beforeEach(() =>
    Effect.runPromise(
        resetTestDb({
            keepTables: ["migration_history"],
            afterReset: (db) =>
                db
                    .query("INSERT INTO public.reference (id) VALUES ('fixed')")
                    .pipe(Effect.asVoid),
        }),
    ),
);
```

`resetTestDb` truncates every public table except `keepTables`, with `RESTART IDENTITY CASCADE`, in one transaction. `beforeReset` and `afterReset` run inside that transaction, so a failure rolls back all of it. A cascade into a kept table or another schema fails the reset. Deadlocks retry up to three times.

The reset checks the worker-copy name and the database comment set at creation. On a confirmed worker copy it first waits up to one second for table locks, capped by `lockTimeoutMs`. If it times out, it rolls back, then cancels and terminates the other client sessions on that database. It logs each termination with the PID, state, age in seconds and up to 200 characters of the last query. After the sessions disconnect, it retries with `lockTimeoutMs` (default 15,000). A reset on a plain test database waits `lockTimeoutMs` without signalling sessions.

If cleanup or the retry fails, the lock timeout error reports the open transactions and any cleanup failure. A session `idle in transaction` usually means the product leaked a transaction.

## Scenario templates

A scenario is a seeded world that many tests start from. `restoreScenario` replaces a worker copy with a copy of the scenario's own template, so a test file skips rebuilding the world.

```ts
import { restoreScenario, type TestScenario } from "@dusk/test-db";
import { readTestWorker } from "@dusk/test-db/worker";
import { Effect } from "effect";
import { beforeAll } from "vitest";

const ledgerWorld: TestScenario<AppError> = {
    name: "ledger",
    sources: [
        new URL("../drizzle/meta/_journal.json", import.meta.url),
        new URL("./worlds/ledger.ts", import.meta.url),
    ],
    build: (database) => seedLedger(database.url),
};

beforeAll(() =>
    Effect.runPromise(
        Effect.gen(function* () {
            const { database } = yield* readTestWorker;
            yield* restoreScenario(ledgerWorld, database);
        }),
    ),
);
```

- `build` seeds a fresh copy of the migrated template, once per scenario version. It runs under the template advisory lock in whichever worker restores first. Other workers wait for that lock, then copy. `build` may leave sessions open; they are terminated before the copy becomes a template.
- `sources` lists files or directories. Their contents, the scenario name and `build`'s source text form a 12-character hash in the template name, `<template>_s_<name>_<hash>`. Changing a migration or seed builds a new template on the next restore and drops that scenario's older templates. List the migration journal and every module the builder imports that shapes the data.
- Scenario template names longer than 61 bytes use a shortened prefix and a `_test_<prefix hash>_<scenario hash>` suffix. The remaining two bytes fit the `_b` suffix used during the build within Postgres's 63-byte limit.
- Scenario templates stay between runs and refuse connections. A failed build drops its partial database.
- A restore terminates every session on the worker copy, drops it and copies the scenario template under the same name, owner and grants. It takes about as long as `CREATE DATABASE`, so restore per file in `beforeAll`, or per test when the world is large.
- Pools must survive terminated sessions. Give a `pg` `Pool` an `error` listener, because it re-emits errors from idle clients and an unhandled one crashes the worker. The next query opens a fresh session. A client checked out across a restore fails its next query.
- Keep sessions off the migrated template during the run. Postgres refuses to copy a template that has sessions, after a five-second wait.
- Tables, sequences, commits and locks behave as on any database: restores copy real data and roll nothing back. Redis is untouched, so keep its reset.

## Lower-level API

- `targetFromEnv` reads the environment above. `assertTestTarget(input)` validates a target and yields `{ database, url }`.
- `createWorkerDatabases({ target, count, lane?, setup? })` makes `count` copies in the caller's scope. Each copy is `{ name, url, template }`. `setup` runs once under the template lock, before copying, and creates the template from `template0` when missing. Make it repeatable, because it also runs against an existing template.
- `createWorkerDatabaseGroup(options[])` does the same for several templates, in declaration order.
- `createTestResources({ target, count, lane?, setup?, databases? })` adds Redis claims and extra databases per worker, and yields `{ lane, workers }`. Claims lock Redis indexes through Postgres advisory locks, flush each database before use and again on release, and fail with `Only N of M Redis databases are free` when the instance runs out.
- `redisCommands(url, commands)` runs a batch of commands on one Redis database and closes the connection. It fails with `TestRedisError`.
- `testResourceCause(cause)` turns an Effect cause into an error for a Promise-based runner hook.

## Dev stack cloning

`@dusk/test-db/dev` is the lower-level database boundary used by `@dusk/dev-stack`. It validates loopback PostgreSQL and explicit `*_dev_*` database names independently of the test target API. `devDatabase` holds a lane lock, prepares a content-addressed template under the same template lock as tests, and clones it through the worker clone implementation. Its scope drops the lane database and keeps the template cache. Dev copies have a distinct database comment and are not test-worker reset targets. `devRedisCapacity` reads the dedicated Redis database capacity. Products use [dev-stack](../dev-stack/README.md), rather than calling these primitives directly.

## Query counts

`createQueryRecorder()` returns `{ logger, measure }`. Pass `logger` as Drizzle's logger, then yield `measure(operation)` to get `{ value, queries }`. It counts statements only, never SQL or parameters. Nested and concurrent measurements count separately. Counts depend on the driver: node-postgres logs transaction statements, postgres-js may omit BEGIN and SAVEPOINT.
