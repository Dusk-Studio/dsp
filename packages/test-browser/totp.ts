import { createHmac } from "node:crypto";

import { Clock, Data, Effect } from "effect";

export class TotpError extends Data.TaggedError("TotpError")<{
    readonly message: string;
}> {}

/** RFC 6238. now is Unix milliseconds; offsetSteps selects an adjacent time window. */
export function totpCodeFromUri(
    uri: string,
    options: { now?: number; offsetSteps?: number } = {},
) {
    return Effect.gen(function* () {
        const now = options.now ?? (yield* Clock.currentTimeMillis);
        return yield* Effect.try({
            try: () => codeFromUri(uri, now, options.offsetSteps ?? 0),
            catch: (cause) =>
                cause instanceof TotpError
                    ? cause
                    : new TotpError({ message: "Invalid TOTP URI" }),
        });
    });
}

function codeFromUri(uri: string, now: number, offset: number): string {
    const url = new URL(uri);
    if (url.protocol !== "otpauth:" || url.hostname !== "totp")
        throw new TotpError({ message: "Expected an otpauth TOTP URI" });
    const secret = url.searchParams.get("secret")?.toUpperCase();
    if (!(secret != null && secret !== "") || !/^[A-Z2-7]+={0,6}$/u.test(secret))
        throw new TotpError({ message: "Invalid base32 TOTP secret" });
    const letters = secret.replace(/=+$/u, "");
    if (![0, 2, 4, 5, 7].includes(letters.length % 8))
        throw new TotpError({ message: "Invalid base32 TOTP length" });
    let accumulator = 0,
        bits = 0;
    const bytes: number[] = [];
    for (const letter of letters) {
        accumulator =
            (accumulator << 5) |
            "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(letter);
        bits += 5;
        if (bits >= 8) {
            bits -= 8;
            bytes.push((accumulator >> bits) & 255);
        }
    }
    if (!bytes.length || (accumulator & ((1 << bits) - 1)) !== 0)
        throw new TotpError({ message: "Invalid base32 TOTP padding" });
    const digits = Number(url.searchParams.get("digits") ?? 6);
    const period = Number(url.searchParams.get("period") ?? 30);
    const algorithm = (url.searchParams.get("algorithm") ?? "SHA1").toLowerCase();
    if (
        !Number.isInteger(digits) ||
        digits < 6 ||
        digits > 8 ||
        !Number.isSafeInteger(period) ||
        period <= 0 ||
        !["sha1", "sha256", "sha512"].includes(algorithm) ||
        !Number.isSafeInteger(now) ||
        now < 0 ||
        !Number.isSafeInteger(offset)
    )
        throw new TotpError({ message: "Invalid TOTP parameters" });
    const step = Math.floor(now / (period * 1000)) + offset;
    if (!Number.isSafeInteger(step) || step < 0)
        throw new TotpError({ message: "Invalid TOTP counter" });
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(step));
    const digest = createHmac(algorithm, Buffer.from(bytes))
        .update(counter)
        .digest();
    const start = digest[digest.length - 1]! & 15;
    return String(
        (digest.readUInt32BE(start) & 0x7fffffff) % 10 ** digits,
    ).padStart(digits, "0");
}
