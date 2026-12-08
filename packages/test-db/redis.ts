import { Socket } from "node:net";

import { Data, Effect, Redacted } from "effect";

import { parseRedisTarget } from "./target.ts";

export class TestRedisError extends Data.TaggedError("TestRedisError")<{
    message: string;
    phase: "connect" | "auth" | "select" | "command" | "reply";
    refused?: boolean;
    detail?: Redacted.Redacted<unknown>;
}> {}

type Reply = string | number | null | Reply[];

function encode(command: readonly string[]): string {
    return `*${command.length}\r\n${command.map((part) => `$${Buffer.byteLength(part)}\r\n${part}\r\n`).join("")}`;
}

/** Parse one RESP2 reply at offset; undefined means more bytes are needed. */
function parse(
    buffer: Buffer,
    offset: number,
): [Reply | Error, number] | undefined {
    const end = buffer.indexOf("\r\n", offset);
    if (end === -1) return undefined;
    const line = buffer.toString("utf8", offset + 1, end);
    const next = end + 2;
    switch (buffer.readUInt8(offset)) {
        case 43: // +
            return [line, next];
        case 45: // -
            return [new Error(`Redis: ${line}`), next];
        case 58: // :
            return [Number(line), next];
        case 36: {
            // $
            const length = Number(line);
            if (length < 0) return [null, next];
            if (buffer.length < next + length + 2) return undefined;
            return [
                buffer.toString("utf8", next, next + length),
                next + length + 2,
            ];
        }
        case 42: {
            // *
            const count = Number(line);
            if (count < 0) return [null, next];
            const items: Reply[] = [];
            let position = next;
            for (let i = 0; i < count; i++) {
                const item = parse(buffer, position);
                if (!item) return undefined;
                if (item[0] instanceof Error) return item;
                items.push(item[0]);
                position = item[1];
            }
            return [items, position];
        }
        default:
            throw new Error("Unexpected Redis reply");
    }
}

/** Redis replies are untrusted, including errors returned by AUTH. */
const runCommands = Effect.fnUntraced(function* (
    target: Effect.Success<ReturnType<typeof parseRedisTarget>>,
    commands: readonly (readonly string[])[],
    select: boolean,
) {
    const { url, index, username, password } = target;
    const setup: { phase: "auth" | "select"; command: readonly string[] }[] = [];
    if (password)
        setup.push({
            phase: "auth",
            command: username ? ["AUTH", username, password] : ["AUTH", password],
        });
    if (select)
        setup.push({ phase: "select", command: ["SELECT", String(index)] });
    const all = [
        ...setup,
        ...commands.map((command) => ({ phase: "command" as const, command })),
    ];
    const { socket } = yield* Effect.acquireRelease(
        Effect.sync(() => {
            const socket = new Socket();
            const closed = new Promise<void>((done) => {
                socket.once("close", () => done());
            });
            return { socket, closed };
        }),
        ({ socket, closed }) =>
            Effect.promise(() => {
                socket.destroy();
                return closed;
            }),
    );
    return yield* Effect.callback<Reply[], TestRedisError>((resume) => {
        let buffer = Buffer.alloc(0);
        const replies: Reply[] = [];
        const fail = (
            message: string,
            phase: TestRedisError["phase"],
            cause?: unknown,
            refused?: boolean,
        ) => {
            resume(
                Effect.fail(
                    new TestRedisError({
                        message,
                        phase,
                        ...(cause === undefined
                            ? {}
                            : { detail: Redacted.make(cause) }),
                        ...(refused === undefined ? {} : { refused }),
                    }),
                ),
            );
        };
        const next = () => {
            const current = all[replies.length];
            if (!current) resume(Effect.succeed(replies.slice(setup.length)));
            else socket.write(encode(current.command));
        };
        socket.setTimeout(10_000, () => fail("Redis timed out", "connect"));
        socket.on("error", (error) =>
            fail("Redis socket failed", "connect", error),
        );
        socket.once("connect", next);
        socket.on("data", (chunk: Buffer) => {
            buffer = Buffer.concat([buffer, chunk]);
            try {
                const reply = parse(buffer, 0);
                if (!reply) return;
                if (reply[0] instanceof Error) {
                    const phase = all[replies.length]?.phase ?? "reply";
                    return fail(
                        `Redis ${phase.toUpperCase()} refused`,
                        phase,
                        reply[0],
                        true,
                    );
                }
                buffer = buffer.subarray(reply[1]);
                replies.push(reply[0]);
                next();
            } catch (error) {
                fail("Unexpected Redis reply", "reply", error);
            }
        });
        socket.once("close", () =>
            fail("Redis closed the connection", "connect"),
        );
        socket.connect({
            host: url.hostname.replace(/^\[|\]$/g, ""),
            port: Number(url.port || 6379),
        });
    });
}, Effect.scoped);

/** Each reply must succeed before sending the next command. */
export const redisCommands = Effect.fnUntraced(function* (
    url: string,
    commands: readonly (readonly string[])[],
) {
    const target = yield* parseRedisTarget(url);
    return yield* runCommands(target, commands, true);
});

/** Probe CONFIG without SELECT. Only an explicit CONFIG refusal falls back. */
export const redisDatabaseCount = Effect.fnUntraced(function* (
    target: Effect.Success<ReturnType<typeof parseRedisTarget>>,
) {
    return yield* runCommands(
        target,
        [["CONFIG", "GET", "databases"]],
        false,
    ).pipe(
        Effect.flatMap(([value]) => {
            if (
                Array.isArray(value) &&
                value[0] === "databases" &&
                typeof value[1] === "string"
            ) {
                const count = Number(value[1]);
                if (Number.isSafeInteger(count) && count >= 1)
                    return Effect.succeed(count);
            }
            return Effect.fail(
                new TestRedisError({
                    message: "Redis reported an invalid database count",
                    phase: "reply",
                }),
            );
        }),
        Effect.catchIf(
            (error) => error.phase === "command" && error.refused === true,
            () => Effect.succeed(16),
        ),
    );
});
