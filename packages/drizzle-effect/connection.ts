import { createHash } from "node:crypto";

import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import type { Connection, Row } from "effect/sql/SqlConnection";
import {
    ConnectionError,
    SqlError,
    StatementTimeoutError,
    UnknownError,
} from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import {
    Client,
    Query,
    type PoolClient,
    type PoolConfig,
    type QueryResult,
    type QueryResultRow,
} from "pg";

export class DrizzleEffectTimeout extends Data.TaggedError(
    "DrizzleEffectTimeout",
)<{
    operation: "acquire" | "statement";
    milliseconds: number;
}> {}

export function timeoutError(
    operation: DrizzleEffectTimeout["operation"],
    milliseconds: number,
) {
    const cause = new DrizzleEffectTimeout({ operation, milliseconds });
    const details = {
        cause,
        operation,
        message: `PostgreSQL ${operation} timed out after ${milliseconds} ms`,
    };
    return new SqlError({
        reason:
            operation === "acquire"
                ? new ConnectionError(details)
                : new StatementTimeoutError(details),
    });
}

export function connectionError(cause: unknown, message: string) {
    return new SqlError({ reason: new ConnectionError({ cause, message }) });
}

export function statementError(cause: unknown) {
    return new SqlError({
        reason: new UnknownError({
            cause,
            message: "Failed to execute PostgreSQL statement",
        }),
    });
}

// node-postgres does not expose a typed, TLS-aware CancelRequest API.
type CancelConnection = Client["connection"] & {
    connect(port: number | string, host?: string): void;
    requestSsl(): void;
    cancel(pid: number, key: number): void;
};

function cancelRequest(
    options: PoolConfig,
    target: PoolClient,
    isPending: () => boolean,
    signal: AbortSignal,
): Promise<"sent" | "skipped" | "failed"> {
    if (
        !("processID" in target) ||
        typeof target.processID !== "number" ||
        !("secretKey" in target) ||
        typeof target.secretKey !== "number"
    ) {
        return Promise.resolve("failed");
    }
    const pid = target.processID;
    const key = target.secretKey;
    return new Promise((resolve) => {
        const client = new Client(options);
        const wire = client.connection as CancelConnection;
        let sent = false;
        let finished = false;
        const finish = (result: "sent" | "skipped" | "failed") => {
            if (finished) return;
            finished = true;
            signal.removeEventListener("abort", abort);
            resolve(result);
            wire.stream.destroy();
        };
        const abort = () => finish("failed");
        const send = () => {
            if (!isPending()) return finish("skipped");
            try {
                wire.cancel(pid, key);
                sent = true;
            } catch {
                abort();
            }
        };
        signal.addEventListener("abort", abort, { once: true });
        wire.on("error", abort);
        wire.once("errorMessage", abort);
        wire.once("end", () => finish(sent ? "sent" : "failed"));
        wire.once("sslconnect", send);
        wire.once("connect", () => {
            if (!client.ssl) send();
            else if (
                !("sslNegotiation" in client) ||
                client.sslNegotiation !== "direct"
            )
                wire.requestSsl();
        });
        if (client.host.startsWith("/"))
            wire.connect(`${client.host}/.s.PGSQL.${client.port}`);
        else wire.connect(client.port, client.host);
    });
}

type PgResult<R extends QueryResultRow> = QueryResult<R> | QueryResult<R>[];

// Older pg declarations omit these members on PoolClient.
type PgLease = PoolClient & {
    readonly connection: Client["connection"];
    readonly connectionParameters: { query_timeout: number | false };
    getTransactionStatus(): "I" | "T" | "E" | null;
};

// Each connection gets its own key, so another bridge's savepoint can't shadow it.
let ownerKeys = 0;

// The types Drizzle's own node-postgres session reads as raw strings: date,
// timestamp, timestamptz, interval and their arrays, plus numeric[].
const rawTypes = new Set([1082, 1114, 1184, 1186, 1182, 1115, 1185, 1187, 1231]);

// Cap named prepared statements per pooled connection and fall back to unnamed
// queries on overflow; a JS LRU alone would leak prepared statements on Postgres
// unless it also issued DEALLOCATE and updated pg's private parsedStatements map.
const MAX_PREPARED_STATEMENTS = 256;
const MAX_SEEN_STATEMENTS = 512;
const MAX_PREPARABLE_TEXT_LENGTH = 65_536;

type PreparedStatements = {
    readonly seen: Set<string>;
    readonly prepared: Map<string, string>;
};

const preparedByClient = new WeakMap<PoolClient, PreparedStatements>();

function preparedStatementsFor(client: PoolClient): PreparedStatements {
    let state = preparedByClient.get(client);
    if (!state) {
        state = { seen: new Set(), prepared: new Map() };
        preparedByClient.set(client, state);
    }
    return state;
}

function selectPreparedName(
    state: PreparedStatements,
    text: string,
    paramsLength: number,
): { name: string | undefined; promoting: boolean } {
    if (paramsLength === 0 || text.length > MAX_PREPARABLE_TEXT_LENGTH)
        return { name: undefined, promoting: false };
    const existing = state.prepared.get(text);
    if (existing !== undefined) return { name: existing, promoting: false };
    if (state.prepared.size >= MAX_PREPARED_STATEMENTS)
        return { name: undefined, promoting: false };
    const key = createHash("sha256").update(text).digest("hex").slice(0, 32);
    if (!state.seen.has(key)) {
        if (state.seen.size >= MAX_SEEN_STATEMENTS) {
            const oldest = state.seen.values().next().value;
            if (oldest !== undefined) state.seen.delete(oldest);
        }
        state.seen.add(key);
        return { name: undefined, promoting: false };
    }
    return { name: `de_${key}`, promoting: true };
}

function overlappingSavepoint() {
    return statementError(
        new Error(
            "PostgreSQL transaction already has an open savepoint in another context",
        ),
    );
}

export function makeConnection(
    poolClient: PoolClient,
    options: PoolConfig,
    statementMs: number,
    cleanupMs: number,
) {
    const client = poolClient as PgLease;
    const prepared = preparedStatementsFor(poolClient);
    const types =
        options.types === undefined
            ? {
                  getTypeParser: (oid: number, format?: "text" | "binary") =>
                      rawTypes.has(oid) && format !== "binary"
                          ? (value: string) => value
                          : client.getTypeParser(oid, format),
              }
            : undefined;
    let tail = Promise.resolve();
    let active: Promise<void> | undefined;
    let closed = false;
    let discard = false;
    const SavepointOwner = Context.Service<{ readonly depth: number }>(
        `@dusk/drizzle-effect/SavepointOwner/${++ownerKeys}`,
    );
    let savepointOwner: typeof SavepointOwner.Service | undefined;
    const ownsSavepoint = (context: Context.Context<never>) =>
        savepointOwner === Context.getOrUndefined(context, SavepointOwner);
    const retire = () => {
        discard = true;
        client.connection.stream.destroy();
    };
    client.on("error", retire);

    function executeQuery<R extends QueryResultRow>(
        text: string,
        params: ReadonlyArray<unknown>,
        rowMode?: "array",
        onRow?: (row: R) => void,
        prepare = true,
    ): Effect.Effect<PgResult<R>, SqlError> {
        return Effect.withFiber((fiber) =>
            enqueue<R>(fiber.context, text, params, rowMode, onRow, prepare),
        );
    }

    function enqueue<R extends QueryResultRow>(
        context: Context.Context<never>,
        text: string,
        params: ReadonlyArray<unknown>,
        rowMode: "array" | undefined,
        onRow: ((row: R) => void) | undefined,
        prepare: boolean,
    ): Effect.Effect<PgResult<R>, SqlError> {
        return Effect.callback((resume) => {
            // Check as we enqueue. Work already queued runs ahead of SAVEPOINT.
            if (!ownsSavepoint(context))
                return resume(Effect.fail(overlappingSavepoint()));
            const previous = tail;
            const turn = Promise.withResolvers<void>();
            const releaseTurn = () => {
                if (active === turn.promise) active = undefined;
                turn.resolve();
            };
            // An interrupted queued statement still leaves the earlier turn in place.
            tail = previous.then(() => turn.promise);

            let stopped = false;
            let cancellation: Promise<void> | undefined;
            let drain = () => Promise.resolve();
            const stop = () => {
                if (cancellation) return cancellation;
                stopped = true;
                clearTimeout(timer);
                cancellation = drain().then(releaseTurn);
                return cancellation;
            };
            const timer = setTimeout(() => {
                void stop().then(() =>
                    resume(Effect.fail(timeoutError("statement", statementMs))),
                );
            }, statementMs);

            void previous.then(() => {
                if (stopped) return;
                const finish = (exit: Exit.Exit<PgResult<R>, SqlError>) => {
                    releaseTurn();
                    clearTimeout(timer);
                    if (!stopped) resume(exit);
                };
                if (closed || discard) {
                    finish(
                        Exit.fail(
                            connectionError(
                                undefined,
                                "PostgreSQL connection is no longer usable",
                            ),
                        ),
                    );
                    return;
                }

                const settled = Promise.withResolvers<void>();
                let response: Exit.Exit<PgResult<R>, SqlError> | undefined;
                let ready = false;
                const { name, promoting } = prepare
                    ? selectPreparedName(prepared, text, params.length)
                    : { name: undefined, promoting: false };
                let parsed = false;
                const onParse = () => {
                    parsed = true;
                };
                let cancelled = false;
                const complete = () => {
                    if (response === undefined || !ready) return;
                    client.off("end", onEnd);
                    client.connection.off("readyForQuery", onReady);
                    if (promoting)
                        client.connection.off("parseComplete", onParse);
                    if (
                        promoting &&
                        parsed &&
                        !discard &&
                        name !== undefined &&
                        prepared.prepared.size < MAX_PREPARED_STATEMENTS
                    ) {
                        prepared.prepared.set(text, name);
                    }
                    settled.resolve();
                    if (!stopped) finish(response);
                };
                const onReady = () => {
                    ready = true;
                    complete();
                };
                const onEnd = () => {
                    response ??= Exit.fail(
                        connectionError(
                            undefined,
                            "PostgreSQL connection closed",
                        ),
                    );
                    discard = true;
                    onReady();
                };
                drain = async () => {
                    if (ready && response !== undefined) return;
                    // Fence the session until the side connection closes and PostgreSQL
                    // confirms the target query was canceled. A late cancel can hit a
                    // later statement if the target completed normally, so retire it.
                    const signal = AbortSignal.timeout(cleanupMs);
                    try {
                        const request =
                            response === undefined
                                ? await cancelRequest(
                                      options,
                                      client,
                                      () => response === undefined,
                                      signal,
                                  )
                                : "skipped";
                        if (
                            request === "failed" ||
                            (request === "sent" && !cancelled && ready)
                        ) {
                            retire();
                            return;
                        }
                        await Promise.race([
                            settled.promise,
                            new Promise<void>((resolve) => {
                                if (signal.aborted) resolve();
                                else
                                    signal.addEventListener(
                                        "abort",
                                        () => resolve(),
                                        { once: true },
                                    );
                            }),
                        ]);
                        if (!ready || (request === "sent" && !cancelled))
                            retire();
                    } catch {
                        retire();
                    }
                };

                const config = {
                    text,
                    values: [...params],
                    rowMode,
                    types,
                    ...(name === undefined ? {} : { name }),
                };
                const query = new Query<R, unknown[]>(config, (cause, result) => {
                    // A parameter pg can't serialize fails in prepare, then pg calls
                    // back again with an empty success on ReadyForQuery. Keep the first.
                    if (response !== undefined) return;
                    if (cause) {
                        cancelled = "code" in cause && cause.code === "57014";
                        response = Exit.fail(statementError(cause));
                        // Local failures can call back without a protocol cycle.
                        if (
                            "readyForQuery" in client &&
                            client.readyForQuery === true
                        )
                            ready = true;
                    } else {
                        response = Exit.succeed(result);
                    }
                    complete();
                });
                if (onRow) query.on("row", onRow);
                active = turn.promise;
                client.once("end", onEnd);
                client.connection.once("readyForQuery", onReady);
                if (promoting) client.connection.once("parseComplete", onParse);
                const parameters = client.connectionParameters;
                const readTimeout = parameters.query_timeout;
                try {
                    // pg reads this synchronously in query(). Only this call uses the bridge deadline.
                    parameters.query_timeout = false;
                    client.query(query);
                    // pg closes a named statement on the wire when bind serialization throws
                    // synchronously without clearing parsedStatements; retire this client.
                    if (name !== undefined && response !== undefined)
                        discard = true;
                } catch (cause) {
                    response = Exit.fail(statementError(cause));
                    retire();
                    onReady();
                } finally {
                    parameters.query_timeout = readTimeout;
                }
            });
            return Effect.promise(stop);
        });
    }

    const readRows = <R extends QueryResultRow>(result: PgResult<R>): R[] =>
        Array.isArray(result) ? result.flatMap((each) => each.rows) : result.rows;
    const executeWith =
        (prepare: boolean): Connection["execute"] =>
        (text, params, transformRows) =>
            Effect.map(
                executeQuery<Row>(text, params, undefined, undefined, prepare),
                (result) => {
                    const rows = readRows(result);
                    return transformRows ? transformRows(rows) : rows;
                },
            );
    const execute = executeWith(true);
    const executeUnprepared = executeWith(false);
    const executeValuesWith =
        (prepare: boolean): Connection["executeValues"] =>
        (text, params) =>
            Effect.map(
                executeQuery<unknown[]>(
                    text,
                    params,
                    "array",
                    undefined,
                    prepare,
                ),
                readRows,
            );
    const executeValues = executeValuesWith(true);
    const executeValuesUnprepared = executeValuesWith(false);
    const executeStream: Connection["executeStream"] = (
        text,
        params,
        transformRows,
    ) =>
        Stream.callback<Row, SqlError>((queue) =>
            executeQuery<Row>(text, params, undefined, (row) => {
                for (const value of transformRows ? transformRows([row]) : [row])
                    Queue.offerUnsafe(queue, value);
            }).pipe(
                Effect.matchCauseEffect({
                    onFailure: (cause) => Queue.failCause(queue, cause),
                    onSuccess: () => Queue.end(queue),
                }),
            ),
        );
    const connection: Connection = {
        execute,
        executeRaw: (text, params) => executeQuery<Row>(text, params),
        executeStream,
        executeValues,
        executeValuesUnprepared,
        executeUnprepared,
    };
    const control = (text: string) =>
        Effect.asVoid(executeQuery<Row>(text, [], undefined, undefined, false));
    const controlIfOpen = (text: string) =>
        Effect.suspend(() => {
            const status = client.getTransactionStatus();
            return !discard && (status === "T" || status === "E")
                ? control(text)
                : Effect.void;
        });
    const retireOnFailure = (effect: Effect.Effect<void, SqlError>) =>
        Effect.tapError(effect, () => Effect.sync(retire));
    return {
        connection,
        control,
        rollback: (savepoint?: string) =>
            controlIfOpen(
                savepoint ? `ROLLBACK TO SAVEPOINT ${savepoint}` : "ROLLBACK",
            ).pipe(retireOnFailure),
        releaseSavepoint: (savepoint: string) => {
            const release = controlIfOpen(`RELEASE SAVEPOINT ${savepoint}`);
            return Effect.catch(release, (failure) => {
                const cause = failure.reason.cause;
                if (
                    cause instanceof Error &&
                    "code" in cause &&
                    cause.code === "25P02"
                ) {
                    return control(`ROLLBACK TO SAVEPOINT ${savepoint}`).pipe(
                        Effect.andThen(release),
                        retireOnFailure,
                        Effect.andThen(Effect.fail(failure)),
                    );
                }
                return Effect.fail(failure).pipe(retireOnFailure);
            });
        },
        withSavepoint: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
            Effect.uninterruptibleMask((restore) =>
                Effect.withFiber<A, E | SqlError, R>((fiber) => {
                    if (!ownsSavepoint(fiber.context))
                        return Effect.fail(overlappingSavepoint());
                    const parent = savepointOwner;
                    savepointOwner = { depth: (parent?.depth ?? 0) + 1 };
                    return restore(effect).pipe(
                        Effect.provideService(SavepointOwner, savepointOwner),
                        Effect.ensuring(
                            Effect.sync(() => {
                                savepointOwner = parent;
                            }),
                        ),
                    );
                }),
            ),
        commit: executeQuery<Row>("COMMIT", [], undefined, undefined, false).pipe(
            Effect.flatMap((result) =>
                !Array.isArray(result) && result.command === "COMMIT"
                    ? Effect.void
                    : Effect.fail(
                          statementError(
                              new Error(
                                  "PostgreSQL rolled back instead of committing",
                              ),
                          ),
                      ),
            ),
        ),
        release: () => {
            closed = true;
            if (active) retire();
            client.off("error", retire);
            client.release(discard || client.getTransactionStatus() !== "I");
        },
    };
}
