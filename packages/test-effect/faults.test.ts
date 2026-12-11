import { assert, describe, it } from "@effect/vitest";
import { Data, Effect, Exit, Fiber, Ref } from "effect";
import { TestClock } from "effect/testing";

import {
    externalFaults,
    faultCellName,
    faultCells,
    Faults,
    injectFault,
    recordFaults,
    sqlFault,
    type Fault,
} from "./index.ts";

class Unavailable extends Data.TaggedError("Unavailable")<{
    readonly kind: string;
}> {}

/** A tiny "external": each put appends to a store. */
const program = (store: Ref.Ref<ReadonlyArray<string>>) =>
    Effect.gen(function* () {
        const faults = yield* Faults;
        const put = (value: string) =>
            faults.at("storage.put")(
                Ref.update(store, (all) => [...all, value]),
                (fault: Fault) => new Unavailable({ kind: fault.kind }),
            );
        yield* put("a");
        yield* put("b");
        yield* faults.at("email.send")(
            Effect.void,
            () => new Unavailable({ kind: "email" }),
        );
    });

const run = (layer: typeof recordFaults) =>
    Effect.gen(function* () {
        const store = yield* Ref.make<ReadonlyArray<string>>([]);
        const exit = yield* program(store).pipe(
            Effect.provide(layer),
            Effect.exit,
        );
        return { exit, stored: yield* Ref.get(store) };
    });

describe("Faults", () => {
    it.effect("records points in call order and injects nothing", () =>
        Effect.gen(function* () {
            const recorded = yield* Effect.gen(function* () {
                const store = yield* Ref.make<ReadonlyArray<string>>([]);
                yield* program(store);
                return yield* (yield* Faults).recorded;
            }).pipe(Effect.provide(recordFaults));
            assert.deepStrictEqual(recorded, [
                "storage.put",
                "storage.put",
                "email.send",
            ]);
        }),
    );

    it("expands only call numbers the clean run reached", () => {
        const cells = faultCells(
            ["storage.put", "storage.put", "email.send"],
            externalFaults,
        );
        assert.deepStrictEqual(cells.map(faultCellName), [
            "fail-before at storage.put#1",
            "lose-reply at storage.put#1",
            "interrupt at storage.put#1",
            "fail-before at storage.put#2",
            "lose-reply at storage.put#2",
            "interrupt at storage.put#2",
            "fail-before at email.send#1",
            "lose-reply at email.send#1",
            "interrupt at email.send#1",
        ]);
    });

    it.effect("fail-before skips the call", () =>
        Effect.gen(function* () {
            const { exit, stored } = yield* run(
                injectFault({
                    point: "storage.put",
                    nth: 2,
                    fault: { kind: "fail-before" },
                }),
            );
            assert.isTrue(Exit.isFailure(exit));
            assert.deepStrictEqual(stored, ["a"]);
        }),
    );

    it.effect("lose-reply runs the call, then fails", () =>
        Effect.gen(function* () {
            const { exit, stored } = yield* run(
                injectFault({
                    point: "storage.put",
                    nth: 2,
                    fault: { kind: "lose-reply" },
                }),
            );
            assert.isTrue(Exit.isFailure(exit));
            assert.deepStrictEqual(stored, ["a", "b"]);
        }),
    );

    it.effect("interrupt stops the caller before the call", () =>
        Effect.gen(function* () {
            const { exit, stored } = yield* run(
                injectFault({
                    point: "storage.put",
                    nth: 1,
                    fault: { kind: "interrupt" },
                }),
            );
            assert.isTrue(Exit.hasInterrupts(exit));
            assert.deepStrictEqual(stored, []);
        }),
    );

    it.effect("delay waits on the test clock", () =>
        Effect.gen(function* () {
            const store = yield* Ref.make<ReadonlyArray<string>>([]);
            const fiber = yield* program(store).pipe(
                Effect.provide(
                    injectFault({
                        point: "storage.put",
                        nth: 1,
                        fault: { kind: "delay", by: "1 minute" },
                    }),
                ),
                Effect.forkChild,
            );
            yield* TestClock.adjust("59 seconds");
            assert.deepStrictEqual(yield* Ref.get(store), []);
            yield* TestClock.adjust("1 second");
            yield* Fiber.join(fiber);
            assert.deepStrictEqual(yield* Ref.get(store), ["a", "b"]);
        }),
    );

    it("builds typed SQL reasons with their retryability", () => {
        assert.strictEqual(
            sqlFault("deadlock", "tx").cause._tag,
            "DeadlockError",
        );
        assert.isTrue(sqlFault("serialization", "tx").isRetryable);
        assert.strictEqual(
            sqlFault("lock-timeout", "tx").cause._tag,
            "LockTimeoutError",
        );
        assert.strictEqual(
            sqlFault("connection", "tx").cause._tag,
            "ConnectionError",
        );
    });
});
