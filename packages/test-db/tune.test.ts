import { Effect } from "effect";
import { expect, it } from "vitest";

import type { TestPostgres } from "./postgres.ts";
import { tunePostgres } from "./tune.ts";

it.each([
    "postgresql://remote.example/test_db",
    "postgresql://localhost/test_db?host=remote.example",
    "postgresql://localhost/test_db#unsafe",
    "https://localhost/test_db",
])("refuses unsafe tuning targets before querying: %s", (url) => {
    const admin: TestPostgres = {
        url,
        query: () => Effect.die("Unsafe tuning query"),
    };
    const error = Effect.runSync(tunePostgres(admin).pipe(Effect.flip));
    expect(error._tag).toBe("TestTargetError");
});
