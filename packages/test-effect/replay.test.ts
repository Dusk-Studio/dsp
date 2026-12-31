import { assert, it } from "@effect/vitest";
import { Effect, Exit, Fiber, Queue, Result, type Schema } from "effect";

import {
    decodeReplayNdjson,
    makeReplayGate,
    makeTestTracer,
    materializeReplayTranscriptWorkspace,
    unexpected,
} from "./index.ts";

const header =
    '{"type":"transcript_start","provider":"files","protocol":"stdio","version":"1","scenario":"read","metadata":{"path":"<workspace>"}}';

it.effect("only whole outbound workspace tokens move with the checkout", () =>
    Effect.gen(function* () {
        const transcript = yield* decodeReplayNdjson(
            [
                header,
                '{"type":"expect_outbound","frame":{"args":["<workspace>",{"cwd":"<workspace>"},"<workspace>/README.md",null]}}',
                '{"type":"emit_inbound","frame":"<workspace>","afterMs":0}',
                '{"type":"runtime_exit","status":"error","error":{"detail":"<workspace>"}}',
            ].join("\r\n"),
        );
        const first = materializeReplayTranscriptWorkspace(transcript, "first");
        assert.deepStrictEqual(first.entries, [
            {
                type: "expect_outbound",
                frame: {
                    args: [
                        "first",
                        { cwd: "first" },
                        "<workspace>/README.md",
                        null,
                    ],
                },
            },
            { type: "emit_inbound", frame: "<workspace>", afterMs: 0 },
            {
                type: "runtime_exit",
                status: "error",
                error: { detail: "<workspace>" },
            },
        ]);
        assert.deepStrictEqual(first.metadata, { path: "<workspace>" });
        assert.deepStrictEqual(transcript.entries[0], {
            type: "expect_outbound",
            frame: {
                args: [
                    "<workspace>",
                    { cwd: "<workspace>" },
                    "<workspace>/README.md",
                    null,
                ],
            },
        });
    }),
);

it.effect.each([
    { reason: "empty transcript", input: "\n ", line: 1 },
    {
        reason: "missing header",
        input: '\n{"type":"runtime_exit","status":"success"}',
        line: 2,
    },
    {
        reason: "missing metadata field",
        input: '{"type":"transcript_start"}',
        line: 1,
    },
    { reason: "duplicate header", input: `${header}\n\n${header}`, line: 3 },
    { reason: "broken JSON", input: `${header}\n \n{`, line: 3 },
    {
        reason: "missing frame",
        input: `${header}\n{"type":"expect_outbound"}`,
        line: 2,
    },
    {
        reason: "negative delay",
        input: `${header}\n{"type":"emit_inbound","frame":0,"afterMs":-1}`,
        line: 2,
    },
    {
        reason: "imaginary exit",
        input: `${header}\n{"type":"runtime_exit","status":"probably"}`,
        line: 2,
    },
    {
        reason: "misspelled label",
        input: `${header}\n{"type":"emit_inbound","lable":"stop","frame":0}`,
        line: 2,
    },
    { reason: "unknown entry", input: `${header}\n{"type":"sleep"}`, line: 2 },
])("rejects $reason at physical line $line", ({ input, line }) =>
    Effect.gen(function* () {
        const error = yield* Effect.flip(decodeReplayNdjson(input));
        assert.strictEqual(error._tag, "ReplayDecodeError");
        assert.strictEqual(error.lineNumber, line);
    }),
);

it.effect.each([true, false])(
    "holds the last frame until release or interruption (interrupt=%s)",
    (interrupt) =>
        Effect.gen(function* () {
            const { entries } = yield* decodeReplayNdjson(
                [
                    header,
                    '{"type":"emit_inbound","frame":"first"}',
                    '{"type":"emit_inbound","label":"end","frame":"last"}',
                    '{"type":"runtime_exit","status":"success"}',
                ].join("\n"),
            );
            const inbox = yield* Queue.unbounded<Schema.Json>();
            const gate = yield* makeReplayGate(["end"]);
            const capture = makeTestTracer();
            const producer = yield* Effect.gen(function* () {
                for (const entry of entries) {
                    if (entry.type !== "emit_inbound") continue;
                    yield* gate.beforeEmit(entry.label);
                    yield* Queue.offer(inbox, entry.frame).pipe(
                        Effect.withSpan("receive", {
                            attributes: { transport: "stdio" },
                        }),
                    );
                }
            }).pipe(Effect.withSpan("run"), capture.trace, Effect.forkChild);
            assert.isTrue(yield* gate.waitForReached("end"));
            assert.strictEqual(yield* Queue.take(inbox), "first");
            assert.strictEqual(yield* Queue.size(inbox), 0);
            capture.assertCount("run", 0);
            if (interrupt) yield* Fiber.interrupt(producer);
            assert.isTrue(yield* gate.release("end"));
            assert.isFalse(yield* gate.release("end"));
            const exit = yield* Fiber.await(producer);
            assert.strictEqual(Exit.hasInterrupts(exit), interrupt);
            assert.strictEqual(Exit.isSuccess(exit), !interrupt);
            assert.strictEqual(yield* Queue.size(inbox), interrupt ? 0 : 1);
            if (!interrupt) assert.strictEqual(yield* Queue.take(inbox), "last");
            capture.assertCount("run", 1);
            capture.assertCount("receive", interrupt ? 1 : 2);
            capture.assertAttributes("receive", { transport: "stdio" });
        }),
);

it.effect(
    "teardown opens blocked gates and reports skipped labels without inventing deliveries",
    () =>
        Effect.gen(function* () {
            const gate = yield* makeReplayGate(["first", "skipped"]);
            yield* gate.beforeEmit("ungated");
            assert.isFalse(yield* gate.release("unknown"));
            assert.isFalse(yield* gate.waitForReached("unknown"));
            const emitter = yield* Effect.forkChild(gate.beforeEmit("first"));
            const waiter = yield* Effect.forkChild(
                gate.waitForReached("skipped"),
            );
            assert.isTrue(yield* gate.waitForReached("first"));
            yield* gate.releaseAll;
            yield* Fiber.join(emitter);
            assert.isFalse(yield* Fiber.join(waiter));
            assert.isTrue(yield* gate.waitForReached("first"));
            assert.isFalse(yield* gate.release("skipped"));
        }),
);

it.effect(
    "duplicate gate labels die before a producer can wait on the wrong one",
    () =>
        Effect.gen(function* () {
            const exit = yield* Effect.exit(makeReplayGate(["send", "send"]));
            assert.strictEqual(
                Result.getOrThrow(Exit.findDefect(exit)),
                "Duplicate replay gate label send",
            );
        }),
);

it.effect(
    "an unconfigured host operation dies with its name and leaves a failed span",
    () =>
        Effect.gen(function* () {
            const host = { remove: unexpected("storage.remove") };
            const capture = makeTestTracer();
            const exit = yield* host.remove().pipe(
                Effect.withSpan("remove", {
                    attributes: { target: "draft" },
                }),
                capture.trace,
                Effect.exit,
            );
            assert.strictEqual(
                Result.getOrThrow(Exit.findDefect(exit)),
                "Unexpected storage.remove",
            );
            const status = capture.query("remove")[0]?.status;
            assert.isTrue(status?._tag === "Ended" && Exit.hasDies(status.exit));
            assert.throws(() => capture.assertCount("remove", 0), /remove/);
            assert.throws(
                () => capture.assertAttributes("remove", { target: "published" }),
                /target/,
            );
            assert.throws(
                () => capture.assertAttributes("remove", { missing: undefined }),
                /missing/,
            );
            assert.throws(() => capture.assertAttributes("upload", {}), /upload/);
            makeTestTracer().assertCount("remove", 0);
        }),
);
