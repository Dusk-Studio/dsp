import { Effect } from "effect";

import type { TestPostgres } from "./postgres.ts";
import { assertLoopbackPostgresUrl } from "./target.ts";

/** Disable durability only on a dedicated local development or test server. */
export const tunePostgres = Effect.fnUntraced(function* (admin: TestPostgres) {
    yield* assertLoopbackPostgresUrl(admin.url);
    for (const setting of ["fsync", "synchronous_commit", "full_page_writes"])
        yield* admin.query(`ALTER SYSTEM SET ${setting} = off`);
    yield* admin.query("SELECT pg_reload_conf()");
});
