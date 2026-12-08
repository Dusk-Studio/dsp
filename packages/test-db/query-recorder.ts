import { AsyncLocalStorage } from "node:async_hooks";

import { Effect, Fiber } from "effect";

export type QueryMeasurement<T> = { value: T; queries: number };

/** Counts Drizzle-logged statements without retaining SQL or parameters. */
export function createQueryRecorder() {
    const operations = new AsyncLocalStorage<{
        queries: number;
        active: boolean;
    }>();
    return {
        logger: {
            logQuery(_query: string, _params: unknown[]): void {
                const operation = operations.getStore();
                if (operation?.active === true) operation.queries++;
            },
        },
        measure: Effect.fnUntraced(function* <A, E, R>(
            operation: Effect.Effect<A, E, R>,
        ) {
            const context = yield* Effect.context<R>();
            const counter = { queries: 0, active: true };
            // Drizzle calls the logger outside Effect. The runtime inherits this async context.
            const value = yield* Effect.callback<A, E>((resume) => {
                const fiber = operations.run(counter, () =>
                    Effect.runForkWith(context)(operation),
                );
                fiber.addObserver(resume);
                return Fiber.interrupt(fiber);
            }).pipe(
                Effect.ensuring(
                    Effect.sync(() => {
                        counter.active = false;
                    }),
                ),
            );
            return { value, queries: counter.queries };
        }),
    };
}
