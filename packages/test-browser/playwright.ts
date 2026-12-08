import { Data, Effect } from "effect";

export class PlaywrightError extends Data.TaggedError("PlaywrightError")<{
    readonly cause: unknown;
    readonly message: string;
}> {}

export function playwright<A>(
    run: (signal: AbortSignal) => Promise<A>,
): Effect.Effect<A, PlaywrightError> {
    return Effect.tryPromise({
        try: run,
        catch: (cause) =>
            new PlaywrightError({
                cause,
                message: cause instanceof Error ? cause.message : String(cause),
            }),
    });
}
