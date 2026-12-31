import { Deferred, Effect, Schema } from "effect";

const name = Schema.NonEmptyString.check(Schema.isTrimmed());
const metadata = {
    provider: name,
    protocol: name,
    version: name,
    scenario: name,
    metadata: Schema.optionalKey(Schema.JsonObject),
};

export const ReplayTranscriptHeader = Schema.Struct({
    type: Schema.Literal("transcript_start"),
    ...metadata,
});

const frame = { label: Schema.optionalKey(name), frame: Schema.Json };

export const ReplayEntry = Schema.Union([
    Schema.Struct({ type: Schema.Literal("expect_outbound"), ...frame }),
    Schema.Struct({
        type: Schema.Literal("emit_inbound"),
        ...frame,
        afterMs: Schema.optionalKey(
            Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
        ),
    }),
    Schema.Struct({
        type: Schema.Literal("runtime_exit"),
        status: Schema.Literals(["success", "error", "cancelled"]),
        error: Schema.optionalKey(Schema.Json),
    }),
]);
export type ReplayEntry = typeof ReplayEntry.Type;

export const ReplayTranscript = Schema.Struct({
    ...metadata,
    entries: Schema.Array(ReplayEntry),
});
export type ReplayTranscript = typeof ReplayTranscript.Type;

export class ReplayDecodeError extends Schema.TaggedError<
    ReplayDecodeError,
    { readonly brand: unique symbol }
>()("ReplayDecodeError", {
    lineNumber: Schema.Int,
    expected: Schema.Literals(["transcript_start", "entry"]),
    cause: Schema.optionalKey(Schema.Defect()),
}) {
    override get message() {
        return `Invalid replay at line ${this.lineNumber}. Expected ${this.expected}.`;
    }
}

const decodeHeader = Schema.decodeEffect(
    Schema.fromJsonString(ReplayTranscriptHeader),
    {
        onExcessProperty: "error",
    },
);
const decodeEntry = Schema.decodeEffect(Schema.fromJsonString(ReplayEntry), {
    onExcessProperty: "error",
});

export const decodeReplayNdjson = Effect.fn("Replay.decodeNdjson")(function* (
    input: string,
): Effect.fn.Return<ReplayTranscript, ReplayDecodeError> {
    let header: typeof ReplayTranscriptHeader.Type | undefined;
    const entries: ReplayEntry[] = [];
    for (const [index, line] of input.split(/\r?\n/u).entries()) {
        if (!line.trim()) continue;
        const lineNumber = index + 1;
        const expected = header === undefined ? "transcript_start" : "entry";
        const invalid = (cause: Schema.SchemaError) =>
            new ReplayDecodeError({ lineNumber, expected, cause });
        if (header === undefined) {
            header = yield* decodeHeader(line).pipe(Effect.mapError(invalid));
        } else {
            entries.push(yield* decodeEntry(line).pipe(Effect.mapError(invalid)));
        }
    }
    if (header === undefined) {
        return yield* new ReplayDecodeError({
            lineNumber: 1,
            expected: "transcript_start",
        });
    }
    const { type: _type, ...info } = header;
    return { ...info, entries };
});

function resolveWorkspace(value: Schema.Json, workspace: string): Schema.Json {
    if (value === "<workspace>") return workspace;
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) {
        return value.map((item) => resolveWorkspace(item, workspace));
    }
    return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
            key,
            resolveWorkspace(item, workspace),
        ]),
    );
}

export function materializeReplayTranscriptWorkspace(
    transcript: ReplayTranscript,
    workspace: string,
): ReplayTranscript {
    return {
        ...transcript,
        entries: transcript.entries.map((entry) =>
            entry.type === "expect_outbound"
                ? { ...entry, frame: resolveWorkspace(entry.frame, workspace) }
                : entry,
        ),
    };
}

export interface ReplayGate {
    readonly beforeEmit: (label: string | undefined) => Effect.Effect<void>;
    readonly waitForReached: (label: string) => Effect.Effect<boolean>;
    readonly release: (label: string) => Effect.Effect<boolean>;
    readonly releaseAll: Effect.Effect<void>;
}

export const makeReplayGate = Effect.fn("Replay.makeGate")(function* (
    labels: ReadonlyArray<string>,
): Effect.fn.Return<ReplayGate> {
    const states = new Map<
        string,
        {
            reached: Deferred.Deferred<boolean>;
            released: Deferred.Deferred<void>;
        }
    >();
    for (const label of labels) {
        if (states.has(label)) {
            return yield* Effect.die(`Duplicate replay gate label ${label}`);
        }
        states.set(label, {
            reached: yield* Deferred.make<boolean>(),
            released: yield* Deferred.make<void>(),
        });
    }
    return {
        beforeEmit: (label) => {
            const state = label === undefined ? undefined : states.get(label);
            return state
                ? Deferred.succeed(state.reached, true).pipe(
                      Effect.andThen(Deferred.await(state.released)),
                  )
                : Effect.void;
        },
        waitForReached: (label) => {
            const state = states.get(label);
            return state ? Deferred.await(state.reached) : Effect.succeed(false);
        },
        release: (label) => {
            const state = states.get(label);
            return state
                ? Deferred.succeed(state.released, undefined)
                : Effect.succeed(false);
        },
        releaseAll: Effect.gen(function* () {
            for (const { reached, released } of states.values()) {
                yield* Deferred.succeed(reached, false);
                yield* Deferred.succeed(released, undefined);
            }
        }),
    };
});
