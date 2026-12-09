import { Effect } from "effect";

/** Retain only counts and elapsed time, never URLs, SQL or parameters. */
export function lifecycleTimings() {
    const totals = new Map<string, { count: number; milliseconds: number }>();
    return {
        measure<A, E, R>(
            operation: string,
            database: string,
            effect: Effect.Effect<A, E, R>,
        ) {
            return Effect.suspend(() => {
                const start = performance.now();
                return effect.pipe(
                    Effect.ensuring(
                        Effect.sync(() => {
                            const key = `${operation} ${database}`;
                            const total = totals.get(key) ?? {
                                count: 0,
                                milliseconds: 0,
                            };
                            total.count++;
                            total.milliseconds += performance.now() - start;
                            totals.set(key, total);
                        }),
                    ),
                );
            });
        },
        log() {
            for (const [operation, total] of totals)
                console.info(
                    `[test-db] ${operation}: ${total.count} calls, ${total.milliseconds.toFixed(1)}ms`,
                );
            totals.clear();
        },
    };
}
