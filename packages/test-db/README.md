# Test database helpers

`@dusk/test-db` gives each Vitest worker its own copy of a migrated Postgres template and, optionally, its own Redis database. It restores the migrated template or a seeded scenario before each test and counts queries. Products own migrations, seeds, settings and Redis configuration.

Add it as a `workspace:*` development dependency.

| Entry point                  | What it is                                                            |
| ---------------------------- | --------------------------------------------------------------------- |
| `@dusk/test-db`              | Reset, scenarios, worker copies, resource claims, Redis, query counts |
| `@dusk/test-db/vitest`       | `dbPreset`, `unitPreset` and `externalPreset` config data             |
| `@dusk/test-db/global-setup` | The global setup `dbPreset` runs                                      |
| `@dusk/test-db/setup`        | The per-worker setup file `dbPreset` runs                             |
| `@dusk/test-db/worker`       | `TestWorker` service and `workerLayer`                                |
| `@dusk/test-db/sql`          | `restoredSql` per-test Effect SQL layer                               |

## Environment

For concurrent local jobs, wrap each command with [dsp-dev test](../dev-stack/README.md#local-test-commands). A lane separates Postgres copies. Redis claims can flush any index from the configured one upward, so give each job a separate server.

- `NODE_ENV=test`.
- `TEST_DATABASE_URL`: the migrated template. It must be a loopback `postgres://` or `postgresql://` URL with no query or fragment, naming a database whose name has a `test` segment, such as `app_test`. Its role owns the template, can create and drop databases, and can signal sessions on the template during worker provisioning. Grant `pg_signal_backend` if template clients use other non-superuser roles. Postgres may hide session state for other roles unless the admin role has `pg_read_all_stats`.
- `REDIS_URL`: optional. A plaintext `redis://` loopback URL with a database index above zero. Point it at a Redis instance used only for tests, because setup flushes every database it claims.
- `TEST_DB_DISPOSABLE`: optional. Set exactly `1` only when the entire Postgres server is discarded after the run. Worker teardown skips clone drops; sessions and advisory locks still close. The reusable CI workflow sets it to `1` for its Postgres service container (`postgres: true`). Leave it unset for shared local Postgres so clones do not accumulate. No environment detection is used. If tests run through Turbo strict env mode, include `TEST_DB_DISPOSABLE` in the test task's `env` list so it reaches the harness.
- `TEST_DB_LANE`: optional. Letters, digits and underscores. Give each concurrent run that shares a template a distinct lane.

A target that breaks these rules fails with `TestTargetError` before any connection opens.

## Vitest wiring

All three presets set `retry: 0` and `allowOnly: !process.env.CI`. Keep these settings when merging product config. A focused test fails in CI. A flaky test gets one attempt.

Migrate the template once, then run Vitest with:

```ts
import { dbPreset } from "@dusk/test-db/vitest";
import { mergeConfig } from "vitest/config";

export default mergeConfig(dbPreset, {
    test: { setupFiles: ["./test/setup.ts"] },
});
```

`dbPreset` runs `*.db.test.ts` files in forked workers with 30-second timeouts. Its global setup copies the template once per worker. Its setup file then points `TEST_DATABASE_URL` and `DATABASE_URL` at the worker's copy, and `REDIS_URL` at the worker's Redis database. Load product settings in a later setup file or in the tests. Effect tests can provide `workerLayer` and yield `TestWorker` for the worker's descriptors.

Vitest 5.1.1's `forks` pool requires Node.js (running Vitest under Bun fails with `child.channel?.unref is not a function`). `dbPreset` stays on `pool: "forks"` to preserve per-worker process and environment isolation. Bun CI callers using `dbPreset` should pass `node-version` (for example `node-version: "26"`) alongside `package-manager: bun` in `reusable-ci.yml` so Vitest runs on an explicit Node runtime without bringing pnpm back.

Worker copies are named `<template>_<lane or default>_w<VITEST_POOL_ID>`, shortened to at most 40 bytes with a readable prefix and a 12-hex-character hash of the full name when needed. This leaves 23 bytes for consumer suffixes such as `_fresh_<16 hex>`; keep derived names within Postgres's 63-byte limit. Teardown drops them through one group finalizer, with at most four drops at once, each on its own session. Every acquired clone gets a drop attempt even if another drop fails. `TEST_DB_DISPOSABLE=1` skips these drops and adds a unique run suffix to the lane in clone names, so sequential suites can share a template without name collisions. Setup or teardown failure enters Vitest's error state as "Global Setup Error" or "Global Teardown Error" and exits nonzero. Concurrent lanes wait for the template advisory lock on a maintenance session before toggling connections and cloning. On lock acquisition, setup repairs a template left with connections disabled by a killed run, before running setup hooks. The lock releases when its session disconnects. After a killed local run, drop its worker copies before retrying the same lane.

At teardown, test-db logs clone and drop counts and elapsed milliseconds per database, plus cleanup wall time or the explicit skip reason. The Vitest setup logs reset counts and elapsed milliseconds per test file at its teardown. Failed operations also count toward elapsed time. Timing logs contain no connection URLs or SQL.

`unitPreset` runs `*.test.ts` and excludes DB and external tests. `externalPreset` runs `*.external.test.ts` with a 30-second timeout.

## Restore between tests

`resetTestDb(database: WorkerDatabase)` drops the worker copy and recreates it from its migrated template with `STRATEGY file_copy`. Rows, schema changes and sequence values return to the template state. Only a worker descriptor with a matching URL, worker name and database comment can be restored. `TestTargetError` rejects other targets. The restore guard refuses sessions whose `backend_type` is `client backend` immediately. It ignores identified Postgres background activity such as autovacuum workers. Rows with a hidden backend type still fail the guard; grant `pg_read_all_stats` to distinguish other roles' background activity. Identity-less exit witnesses are rechecked for up to two seconds while connections remain disabled.

Close all test clients before restoring. A connected client session fails with `TestDatabaseLeakError`, which names each PID, backend type, state and age without reading SQL or parameters. Restore refuses new connections while checking, never terminates sessions and never retries a leak. This catches idle pools as well as open transactions. The previous database remains available after a leak failure so its owner can close it.

Use the per-test layer with `@effect/vitest` so its pool closes at the end of each test:

```ts
import { layer } from "@effect/vitest";
import { restoredSql } from "@dusk/test-db/sql";
import { workerLayer } from "@dusk/test-db/worker";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql/SqlClient";

layer(restoredSql().pipe(Layer.provide(workerLayer)), {
    buildPerTest: true,
})("ledger", (it) => {
    it.effect("reads a clean ledger", () =>
        Effect.gen(function* () {
            const sql = yield* SqlClient;
            yield* sql`SELECT * FROM ledger`;
        }),
    );
});
```

`restoredSql(world?)` restores first, then provides `SqlClient` through `@dusk/drizzle-effect` with a scoped pool of up to eight connections. Fixtures and application code use that same client. Transactions commit normally; concurrent sessions, locks and isolation retain real Postgres behavior. Never share this layer across tests: `buildPerTest: true` gives each test its own database state and pool lifetime. `sql.db.test.ts` proves clean state across two committing tests.

For plain Vitest, read the descriptor with `readTestWorker`, call `resetTestDb(database)` in `beforeEach`, and close all product pools in `afterEach`. Scope resources within each test rather than retaining them across restores.

## Scenario templates

```ts
import { scenario } from "@dusk/test-db";
import { restoredSql } from "@dusk/test-db/sql";

const ledgerWorld = scenario("ledger", (database) => seedLedger(database.url), {
    key: migrationFingerprint + seedFingerprint,
});
const ledgerSql = restoredSql(ledgerWorld);
```

`scenario(name, build, { key })` defines a seeded template. The caller's key must cover migrations, the builder and every input that shapes its data, because DSP hashes the name and key without reading source files. A changed key creates a new cache entry. Templates remain cached between runs and across other keys. `scenario.db.test.ts` proves one build per key, repeat restores and concurrent workers sharing one build.

`restoreScenario(world, database)` checks the fingerprint cache first. A cached restore takes a shared maintenance-session advisory lock keyed by template, scenario name and fingerprint. A miss takes the exclusive build lock for that fingerprint, checks the cache again, then builds only if still absent. Other builders of the same fingerprint wait and reuse the completed template. Cached restores of other fingerprints do not wait for that build. The builder receives a scoped `WorkerDatabase`; every connection it opens must close before it returns. A leaked builder session fails with `TestDatabaseLeakError`, and the partial build is dropped. Completed templates refuse connections.

Names use `<template>_s_<name>_<hash>`, shortened to reserve the `_b` build suffix within Postgres's 63-byte limit. Scenario names contain only letters, digits and underscores. Each worker keeps its own database name, owner and grants after a restore.

## Lock races

`lockWaiters(db, target)` reads blocked session metadata through a scoped `TestPostgres` client acquired with `openPostgres(url)`. Targets select `{ blockerPid }`, `{ advisory: true }`, or `{ relation, tupleMode? }`. Relation targets inspect tuple locks rather than unrelated relation reads. Results contain `pid`, `in_transaction` and total `waiting`; no statement text is read.

`openPostgres` reads its backend PID once at connection time. Queries share one interruptible permit per client, held through execution and cancellation cleanup. Interrupting a query waiting for the permit never submits it to Postgres. Interrupting a running query attempts to cancel the backend statement through a short-lived connection. After a successful cancel, it waits for the query to settle before interruption returns and the scope closes the client, so a blocked advisory-lock statement leaves no waiting lock. If the cancellation connection or command fails, interruption completes without waiting for the query, and the scope closes the client's socket.

`raceWhileLocked({ hold, attempts, waiters, count, timeoutMs? })` starts contenders inside the caller's lock holder, waits until the expected sessions block, releases the holder and joins the contenders. `hold(body)` must release its transaction or lock even if `body` fails. `waiters` returns the matching rows; the default deadline is five seconds. `locks.db.test.ts` proves the observed blocker and completion after release.

## Local Postgres tuning

`tunePostgres(admin)` disables `fsync`, `synchronous_commit` and `full_page_writes` through `ALTER SYSTEM`, then reloads configuration. `admin` is a scoped `TestPostgres` client acquired with `openPostgres(url)`. `dsp-tune-postgres <url>` opens that client for a one-off command. Both validate a loopback PostgreSQL URL with no query or fragment before executing settings; the CLI validates before connecting.

Use this only on a dedicated, disposable development or test server: these settings affect the whole server and remove crash durability. Tuning does not mount tmpfs or restart Postgres. Managed [dev-stack](../dev-stack/README.md) servers start with the same settings in their private data directory.

## Lower-level API

- `targetFromEnv` reads the environment above. `assertTestTarget(input)` validates a target and yields `{ database, url }`.
- `createWorkerDatabases({ target, count, lane?, setup? })` makes `count` copies in the caller's scope. Each copy is `{ name, url, template }`. `setup` runs once under the template lock, before copying, and creates the template from `template0` when missing. Make it repeatable, because it also runs against an existing template.
- `createWorkerDatabaseGroup(options[])` does the same for several templates, in declaration order.
- `createTestResources({ target, count, lane?, setup?, databases? })` adds Redis claims and extra databases per worker, and yields `{ lane, workers }`. Claims lock Redis indexes through Postgres advisory locks, flush each database before use and again on release, and fail with `Only N of M Redis databases are free` when the instance runs out.
- `redisCommands(url, commands)` runs a batch of commands on one Redis database and closes the connection. It fails with `TestRedisError`.
- `testResourceCause(cause)` turns an Effect cause into an error for a Promise-based runner hook.

## Dev provisioning

`@dusk/test-db/dev` is the lower-level database boundary used by `@dusk/dev-stack`. It validates loopback PostgreSQL and explicit `*_dev_*` database names independently of the test target API. `devDatabase` holds a lane lock, prepares a content-addressed template under the same template lock as tests, and clones it through the worker clone implementation. Its scope drops the lane database and keeps the template cache. Dev copies have a distinct database comment and are not test-worker reset targets. `devRedisCapacity` reads the dedicated Redis database capacity. Products use [dev-stack](../dev-stack/README.md), rather than calling these primitives directly.

## Query counts

`createQueryRecorder()` returns `{ logger, measure }`. Pass `logger` as Drizzle's logger, then yield `measure(operation)` to get `{ value, queries }`. It counts statements only, never SQL or parameters. Nested and concurrent measurements count separately. Counts depend on the driver: node-postgres logs transaction statements, postgres-js may omit BEGIN and SAVEPOINT.
