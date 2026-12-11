import { Effect } from "effect";

import type { TestPostgres } from "./postgres.ts";
import { TestTargetError } from "./target.ts";

export type LockTarget =
    | {
          relation: string | readonly string[];
          tupleMode?:
              | "AccessShareLock"
              | "RowShareLock"
              | "ExclusiveLock"
              | "AccessExclusiveLock";
      }
    | { advisory: true }
    | { blockerPid: number };

/** Find blocked sessions through lock metadata, without reading statement text. */
export function lockWaiters(db: TestPostgres, target: LockTarget) {
    const params =
        "blockerPid" in target
            ? [target.blockerPid]
            : "advisory" in target
              ? []
              : [
                    typeof target.relation === "string"
                        ? [target.relation]
                        : [...target.relation],
                    target.tupleMode ?? null,
                ];
    const matching =
        "blockerPid" in target
            ? "$1 = ANY(pg_blocking_pids(activity.pid))"
            : "advisory" in target
              ? `EXISTS (SELECT 1 FROM pg_locks locks WHERE locks.pid = activity.pid AND locks.locktype = 'advisory' AND NOT locks.granted)`
              : `EXISTS (SELECT 1 FROM pg_locks locks WHERE locks.pid = activity.pid AND locks.locktype = 'tuple'
            AND ($2::text IS NULL OR locks.mode = $2)
            AND locks.database = (SELECT oid FROM pg_database WHERE datname = current_database())
            AND locks.relation IN (SELECT to_regclass(name) FROM unnest($1::text[]) name))`;
    return db
        .query<{ pid: number; in_transaction: boolean; waiting: number }>(
            `SELECT activity.pid, activity.xact_start IS NOT NULL AS in_transaction, count(*) OVER ()::int AS waiting
         FROM pg_stat_activity activity WHERE activity.datname = current_database()
            AND activity.pid <> pg_backend_pid() AND activity.state = 'active' AND activity.wait_event_type = 'Lock'
            AND cardinality(pg_blocking_pids(activity.pid)) > 0 AND ${matching}`,
            params,
        )
        .pipe(Effect.map(({ rows }) => rows));
}

/** Hold a caller-selected lock until all contenders are observed waiting, then release and join. */
export async function raceWhileLocked<A>(options: {
    hold: (body: () => Promise<void>) => Promise<void>;
    attempts: () => Promise<A>;
    waiters: () => Promise<readonly { pid: number }[]>;
    count: number;
    timeoutMs?: number;
}): Promise<A> {
    let completion: Promise<A> | undefined;
    let failure: unknown;
    try {
        await options.hold(async () => {
            completion = options.attempts();
            // Attach a rejection handler immediately while the holder is still running.
            void completion.catch(() => {});
            const deadline = performance.now() + (options.timeoutMs ?? 5_000);
            while ((await options.waiters()).length < options.count) {
                if (performance.now() >= deadline)
                    throw new TestTargetError({
                        message: `Expected ${options.count} blocked sessions before the lock deadline`,
                    });
                await new Promise<void>((resolve) => setTimeout(resolve, 10));
            }
        });
    } catch (error) {
        failure = error;
    }
    // Join after hold has committed or rolled back, including timeout and failure paths.
    if (completion === undefined) {
        if (failure !== undefined) throw failure;
        throw new TestTargetError({
            message: "Lock holder did not run the race body",
        });
    }
    const result = await completion;
    if (failure !== undefined) throw failure;
    return result;
}
