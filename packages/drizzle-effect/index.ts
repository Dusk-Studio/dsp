import { AsyncLocalStorage } from "node:async_hooks";

import { makeCompiler } from "@effect/sql-pg/PgClient";
import { DrizzleQueryError } from "drizzle-orm/errors";
import type { Logger } from "drizzle-orm/logger";
import { PgSelectBase } from "drizzle-orm/pg-core";
import { drizzle, type PgRemoteDatabase } from "drizzle-orm/pg-proxy";
import { QueryPromise } from "drizzle-orm/query-promise";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Effectable from "effect/Effectable";
import * as Layer from "effect/Layer";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import type { Connection } from "effect/sql/SqlConnection";
import { isSqlError, SqlError } from "effect/sql/SqlError";
import { Pool, type PoolClient, type PoolConfig } from "pg";

import {
    connectionError,
    makeConnection,
    statementError,
    timeoutError,
} from "./connection.ts";

export { DrizzleEffectTimeout } from "./connection.ts";
export { SqlClient as SqlClientTag } from "effect/sql/SqlClient";

export interface DrizzleEffectConfig {
    readonly pool: Pool | PoolConfig;
    readonly acquireTimeoutMs?: number;
    readonly statementTimeoutMs?: number;
    readonly cleanupTimeoutMs?: number;
    readonly spanAttributes?: ReadonlyArray<readonly [string, unknown]>;
}

function timeoutMs(value: number | undefined, defaultMs: number) {
    const ms = value ?? defaultMs;
    if (!validTimeout(ms))
        throw new RangeError(
            "PostgreSQL deadlines must be positive timer durations in milliseconds",
        );
    return ms;
}

function validTimeout(ms: number | undefined): ms is number {
    return (
        ms !== undefined &&
        Number.isSafeInteger(ms) &&
        ms > 0 &&
        ms <= 2_147_483_647
    );
}

class CleanupFailure extends SqlError {
    readonly failure: SqlError;

    constructor(failure: SqlError) {
        super({ reason: failure.reason });
        this.failure = failure;
    }
}

function typedCleanup<E>(
    cause: Cause.Cause<E | SqlError>,
    bodyCause: Cause.Cause<E> | undefined,
): Cause.Cause<E | SqlError> {
    const failures = cause.reasons.flatMap((reason) =>
        Cause.isDieReason(reason) && reason.defect instanceof CleanupFailure
            ? [
                  Cause.makeFailReason(reason.defect.failure).annotate(
                      Cause.reasonAnnotations(reason),
                  ),
              ]
            : [],
    );
    if (failures.length === 0) return cause;
    // Effect promotes the body failures too when it combines them with cleanup defects.
    return Cause.combine(
        bodyCause ?? Cause.empty,
        Cause.fromReasons([
            ...failures,
            ...cause.reasons.filter(Cause.isInterruptReason),
        ]),
    );
}

const markCleanupFailure = Effect.mapError(
    (failure: SqlError) => new CleanupFailure(failure),
);

export function layer(
    config: DrizzleEffectConfig,
): Layer.Layer<SqlClient.SqlClient, SqlError> {
    const acquireMs = timeoutMs(config.acquireTimeoutMs, 5_000);
    const statementMs = timeoutMs(config.statementTimeoutMs, 30_000);
    const cleanupMs = timeoutMs(config.cleanupTimeoutMs, 1_000);

    const configuredPool = config.pool;
    const spanAttributes = [
        ["db.system.name", "postgresql"],
        ...(config.spanAttributes ?? []),
    ] as const;
    return Layer.effect(
        SqlClient.SqlClient,
        Effect.gen(function* () {
            const pool =
                "connect" in configuredPool
                    ? configuredPool
                    : (yield* Effect.acquireRelease(
                          Effect.try({
                              try: () => {
                                  const owned = new Pool({
                                      ...configuredPool,
                                      connectionTimeoutMillis: validTimeout(
                                          configuredPool.connectionTimeoutMillis,
                                      )
                                          ? Math.min(
                                                configuredPool.connectionTimeoutMillis,
                                                acquireMs,
                                            )
                                          : acquireMs,
                                  });
                                  const liveClients = new Set<Promise<void>>();
                                  owned.on("connect", (client) => {
                                      let settled = false;
                                      const closed = new Promise<void>(
                                          (resolve) => {
                                              client.once("end", () => {
                                                  settled = true;
                                                  liveClients.delete(closed);
                                                  resolve();
                                              });
                                          },
                                      );
                                      if (!settled) liveClients.add(closed);
                                  });
                                  owned.on("error", () => {}); // The pool removes failed idle clients.
                                  return { owned, liveClients };
                              },
                              catch: (cause) =>
                                  connectionError(
                                      cause,
                                      "Failed to create PostgreSQL pool",
                                  ),
                          }),
                          ({ owned, liveClients }) =>
                              Effect.tryPromise(async () => {
                                  await owned.end();
                                  // pg-pool@3 resolves pool.end() before individual
                                  // client sockets finish closing on Postgres.
                                  await Promise.all(liveClients);
                              }).pipe(
                                  Effect.interruptible,
                                  Effect.timeoutOption(cleanupMs),
                                  Effect.ignore,
                              ),
                      )).owned;
            const connectMs = pool.options.connectionTimeoutMillis;
            if (!validTimeout(connectMs) || connectMs > acquireMs)
                return yield* connectionError(
                    undefined,
                    "Supplied PostgreSQL pool requires a positive connectionTimeoutMillis at most acquireTimeoutMs",
                );
            const leases = new WeakMap<
                Connection,
                ReturnType<typeof makeConnection>
            >();
            // One scope finalizer owns the checked-out client, including any interrupted acquisition.
            const acquirer = Effect.acquireRelease(
                Effect.map(
                    acquireClient(pool, acquireMs, connectMs),
                    (client) => {
                        const lease = makeConnection(
                            client,
                            pool.options,
                            statementMs,
                            cleanupMs,
                        );
                        leases.set(lease.connection, lease);
                        return lease;
                    },
                ),
                (lease) => Effect.sync(lease.release),
                { interruptible: true },
            ).pipe(Effect.map((lease) => lease.connection));
            const sql = yield* SqlClient.make({
                acquirer,
                driver: "pg",
                compiler: makeCompiler(),
                spanAttributes,
            });
            const runTransaction = SqlClient.makeWithTransaction({
                transactionService: sql.transactionService,
                spanAttributes,
                acquireConnection: (restore) => restore(acquirer),
                begin: (conn, statement) =>
                    leases.get(conn)!.control(statement ?? "BEGIN"),
                savepoint: (conn, id) =>
                    leases.get(conn)!.control(`SAVEPOINT effect_sql_${id}`),
                commit: (conn) => leases.get(conn)!.commit,
                rollback: (conn) =>
                    leases.get(conn)!.rollback().pipe(markCleanupFailure),
                rollbackSavepoint: (conn, id) =>
                    leases
                        .get(conn)!
                        .rollback(`effect_sql_${id}`)
                        .pipe(markCleanupFailure),
                releaseSavepoint: (conn, id) =>
                    leases
                        .get(conn)!
                        .releaseSavepoint(`effect_sql_${id}`)
                        .pipe(markCleanupFailure),
            });
            const withTransaction: SqlClient.SqlClient["withTransaction"] = <
                A,
                E,
                R,
            >(
                body: Effect.Effect<A, E, R>,
            ) =>
                Effect.uninterruptibleMask((restore) => {
                    let bodyCause: Cause.Cause<E> | undefined;
                    const run = runTransaction(
                        Effect.onError(body, (cause) =>
                            Effect.sync(() => {
                                bodyCause = cause;
                            }),
                        ),
                    );
                    const transaction = Effect.withFiber<A, E | SqlError, R>(
                        (fiber) => {
                            const parent = Context.getOrUndefined(
                                fiber.context,
                                sql.transactionService,
                            );
                            return parent
                                ? Effect.flatMap(
                                      SqlClient.activeTransactionConnection(
                                          parent,
                                      ),
                                      (conn) =>
                                          leases.get(conn)!.withSavepoint(run),
                                  )
                                : run;
                        },
                    );
                    return restore(transaction).pipe(
                        Effect.catchCause((cause) =>
                            // Effect's transaction helper makes cleanup failures defects.
                            Effect.failCause(typedCleanup(cause, bodyCause)),
                        ),
                    );
                });
            return Object.assign(sql, { withTransaction });
        }),
    ).pipe(Layer.provide(Reactivity.layer));
}

function acquireClient(pool: Pool, acquireMs: number, connectMs: number) {
    return Effect.callback<PoolClient, SqlError>((resume, signal) => {
        let expired = false;
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        pool.connect((cause, client) => {
            settled = true;
            clearTimeout(timer);
            if (expired || signal.aborted) {
                client?.release();
            } else if (cause || !client) {
                resume(
                    Effect.fail(
                        cause?.message ===
                            "timeout exceeded when trying to connect" ||
                            cause?.message ===
                                "Connection terminated due to connection timeout"
                            ? timeoutError("acquire", connectMs)
                            : connectionError(
                                  cause,
                                  "Failed to acquire PostgreSQL connection",
                              ),
                    ),
                );
            } else {
                resume(Effect.succeed(client));
            }
        });
        // pg schedules its waiter removal inside connect(), before the bridge deadline.
        if (!settled)
            timer = setTimeout(() => {
                expired = true;
                resume(Effect.fail(timeoutError("acquire", acquireMs)));
            }, acquireMs);
        return Effect.sync(() => clearTimeout(timer));
    });
}

const drizzleExecution = new AsyncLocalStorage<
    <A>(statement: Effect.Effect<A, SqlError>) => Promise<A>
>();

export function makeEffectDb<S extends Record<string, unknown>>(
    schema: S,
    logger?: Logger,
): Effect.Effect<PgRemoteDatabase<S>, never, SqlClient.SqlClient> {
    return Effect.map(SqlClient.SqlClient, (client) =>
        drizzle(
            async (text, params, method) => {
                const run = drizzleExecution.getStore();
                if (!run)
                    throw new Error(
                        "Run Drizzle queries by yielding them in an Effect or using runQuery",
                    );
                const statement = client.unsafe(text, params);
                const rows = await run(
                    method === "execute"
                        ? statement.withoutTransform
                        : statement.values,
                );
                return { rows: [...rows] };
            },
            { schema, ...(logger === undefined ? {} : { logger }) },
        ),
    );
}

export function runQuery<A>(query: PromiseLike<A>): Effect.Effect<A, SqlError> {
    return Effect.contextWith((services) =>
        Effect.callback((resume, signal) => {
            const run = Effect.runPromiseWith(services);
            const controller = new AbortController();
            const pending: Promise<unknown>[] = [];
            const close = async () => {
                controller.abort();
                await Promise.allSettled(pending);
            };
            const settled = drizzleExecution.run(
                (statement) => {
                    signal.throwIfAborted();
                    controller.signal.throwIfAborted();
                    const result = run(statement, { signal: controller.signal });
                    pending.push(result);
                    return result;
                },
                async () => query,
            );
            void settled
                .then(Effect.succeed, (error: unknown) => {
                    const cause =
                        error instanceof DrizzleQueryError ? error.cause : error;
                    return Effect.fail(
                        isSqlError(cause) ? cause : statementError(cause),
                    );
                })
                .then(async (exit) => {
                    await close();
                    resume(exit);
                });
            return Effect.promise(close);
        }),
    );
}

declare module "drizzle-orm/query-promise" {
    interface QueryPromise<T> extends Effect.Effect<T, SqlError> {}
}

const queryEffect = Effectable.Prototype<QueryPromise<unknown>>({
    label: "DrizzleQuery",
    evaluate() {
        return runQuery(this);
    },
});

// PgSelectBase copies the promise methods instead of extending QueryPromise.
for (const prototype of [QueryPromise.prototype, PgSelectBase.prototype]) {
    if (!Effect.isEffect(prototype)) Object.assign(prototype, queryEffect);
}
