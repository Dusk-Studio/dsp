#!/usr/bin/env node
import { Effect } from "effect";

import { openPostgres } from "./postgres.ts";
import { assertLoopbackPostgresUrl } from "./target.ts";
import { tunePostgres } from "./tune.ts";

const input = process.argv[2];
if (!input || process.argv.length !== 3) {
    console.error("Usage: dsp-tune-postgres <url>");
    process.exitCode = 1;
} else {
    const result = await Effect.runPromiseExit(
        Effect.scoped(
            Effect.gen(function* () {
                const url = yield* assertLoopbackPostgresUrl(input);
                yield* tunePostgres(yield* openPostgres(url.href));
            }),
        ),
    );
    if (result._tag === "Failure") {
        console.error(
            "Postgres tuning failed; use a loopback PostgreSQL URL and an admin role",
        );
        process.exitCode = 1;
    }
}
