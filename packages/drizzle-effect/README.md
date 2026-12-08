# Drizzle on Effect 4

`@dusk/drizzle-effect` runs Drizzle's PostgreSQL query builders on Effect SQL through node-postgres. Yield a Drizzle query inside `sql.withTransaction` to share a connection with raw SQL. Nested calls use savepoints. While a savepoint is open, statements and sibling savepoints from its parent context fail with `SqlError`. Await the nested transaction before resuming work in the parent. `db.execute` returns flat named rows, and mapped queries use positional rows.

The bridge runs its own node-postgres connection handling instead of `@effect/sql-pg`'s client, because it holds a connection until a CancelRequest's outcome is known. Without that fence, a late cancel can stop the next statement on a reused connection.

## Setup

```ts
import { layer, makeEffectDb, SqlClientTag } from "@dusk/drizzle-effect";
import * as Effect from "effect/Effect";

import * as schema from "./schema.ts";

const database = layer({ pool: { connectionString, max: 10 } });

const insertUser = Effect.gen(function* () {
    const sql = yield* SqlClientTag;
    const db = yield* makeEffectDb(schema);

    return yield* sql.withTransaction(
        Effect.gen(function* () {
            yield* db.insert(schema.users).values({ id: 1 });
            return yield* sql`SELECT id FROM users WHERE id = ${1}`;
        }),
    );
}).pipe(Effect.provide(database));
```

Use `runQuery(query)` to run a Drizzle thenable explicitly. Import the Drizzle helpers you need from `drizzle-orm`.

## Configuration

- Pass node-postgres `PoolConfig` to let the layer own the pool, or pass an existing `Pool` whose lifecycle you manage. A supplied pool requires a positive integer `connectionTimeoutMillis` at most `acquireTimeoutMs`. The bridge sets that bound for pools it creates.
- Every query through the bridge, raw `sql` included, reads `date`, `timestamp`, `timestamptz`, `interval`, their arrays and `numeric[]` as the strings PostgreSQL sends, the same set Drizzle's node-postgres driver reads raw. Drizzle's column modes map them from there. Supply `types` in the pool configuration to use your own parsers.
- Pass an optional Drizzle logger as `makeEffectDb(schema, logger)`. Supply tracing attributes via `spanAttributes`. SQL spans use the application's Effect tracer.
- `acquireTimeoutMs` defaults to 5,000 ms and covers checkout and connection setup. `statementTimeoutMs` defaults to 30,000 ms and includes time queued behind a statement on the same connection. The bridge overrides pg's `query_timeout` for its own statements. `cleanupTimeoutMs` defaults to 1,000 ms and bounds cancel, drain and pool shutdown waits. A timed-out statement can spend up to that cleanup budget before returning. Transaction control statements have their own statement deadlines.

An interrupt before dispatch drops the queued work. An interrupt after dispatch can send PostgreSQL's CancelRequest over a separate connection. The bridge holds the work connection until PostgreSQL confirms cancellation and it is ready for the next command. It discards the connection if cleanup is uncertain. When a body catches a PostgreSQL error that leaves its savepoint aborted, the bridge rolls back to the savepoint and returns the release error. At the outermost level, the bridge checks the commit tag so PostgreSQL's implicit rollback cannot appear as a successful commit.

## Errors

The Effect error channel uses Effect SQL's `SqlError`. The bridge puts `DrizzleEffectTimeout` in `error.reason.cause` for its deadlines, with `operation` and `milliseconds`. The reason tag is `ConnectionError` for checkout and `StatementTimeoutError` for SQL. Other checkout failures use `ConnectionError`. Statement failures use `UnknownError` with the original driver cause. If both the transaction body and rollback fail, the Effect cause contains both failures. Fiber interruption remains interruption.
