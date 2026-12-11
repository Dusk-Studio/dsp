import { layer as bridge } from "@dusk/drizzle-effect";
import { Effect, Layer } from "effect";

import { resetTestDb } from "./reset.ts";
import { restoreScenario, type TestScenario } from "./scenario.ts";
import { TestWorker } from "./worker.ts";

/** Build per test so the bridge closes its pool before the next restore. */
export function restoredSql<E = never, R = never>(world?: TestScenario<E, R>) {
    return Layer.unwrap(
        Effect.gen(function* () {
            const { database } = yield* TestWorker;
            if (world) yield* restoreScenario(world, database);
            else yield* resetTestDb(database);
            return bridge({ pool: { connectionString: database.url, max: 8 } });
        }),
    );
}
