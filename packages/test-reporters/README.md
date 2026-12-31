# Test reporters

`@dusk/test-reporters` writes each Vitest or Playwright run into a report folder under `.reports/`, using the [report contract](../test-artifacts/README.md). It also supplies the journey API for Playwright tests with named actors and steps.

Add it as a `workspace:*` development dependency. Vitest and `@playwright/test` are optional peers; each entry point imports only its own runner. Create `mimir.json` at the product root and gitignore `.reports/`.

| Entry point                       | What it is                                                 |
| --------------------------------- | ---------------------------------------------------------- |
| `@dusk/test-reporters/vitest`     | Vitest reporter class, default export                      |
| `@dusk/test-reporters/playwright` | Playwright reporter module                                 |
| `@dusk/test-reporters/journey`    | `test`, `expect`, `actor`, `step`, `playwright` and errors |

The product owns its Playwright config: projects, base URL, web server, browser setup, retries and trace settings. The reporter and the journey fixture work inside that config.

## Choose the group

Each run reports into groups declared in `mimir.json`:

- Vitest uses the Vitest project names as group names. Playwright uses the Playwright project names.
- With no project names, the reporter uses the only group of a matching kind.
- `{ suite: "<group>" }` names the group explicitly and overrides both.

Every selected group must exist with a kind the runner reports. Vitest supports `unit` and `db` by default, or `browser` with `{ kind: "browser" }` for suites that drive a browser. Playwright supports `browser`. Selected groups must share one kind. Otherwise the reporter throws `Select groups of one kind in mimir.json. Selected groups: ...` before any test runs. Without `mimir.json` it throws `Could not find mimir.json from <dir>`. An invalid `mimir.json` throws the schema error.

`projectRoot` sets the folder that holds `mimir.json` and `.reports/` when it is not an ancestor of the runner's root.

## Vitest

```ts
import MimirReporter from "@dusk/test-reporters/vitest";
import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        retry: 0,
        allowOnly: !process.env.CI,
        reporters: ["default", new MimirReporter({ suite: "logic-unit" })],
    },
});
```

The reporter writes one attempt per retry and repetition. Module, suite and unhandled errors become run-level `errors`. A run with no test modules records `Vitest ran no test modules`. With coverage enabled, the reporter adds a `json-summary` coverage reporter if missing and attaches the summary to the report.

For case errors, the reporter keeps a supplied location. Otherwise it uses the first Vitest stack frame that matches the test file and has a positive integer line and column. The derived location uses a repository-relative file path.

## Playwright

```ts
import { defineConfig } from "@playwright/test";

export default defineConfig({
    retries: 0,
    forbidOnly: Boolean(process.env.CI),
    reporter: [["list"], ["@dusk/test-reporters/playwright"]],
    projects: [{ name: "journeys", use: { baseURL: "http://localhost:5173" } }],
});
```

The project name `journeys` matches a `browser` group in `mimir.json`. A worker that exits mid-test records a run-level error. With several projects, each case key includes its project name.

Screenshots and traces attach only to failed attempts. Clips attach whenever `DUSK_RECORD=1` produced them.

## Journeys

A journey is a Playwright test written as an Effect, with one named actor per person and one step per thing that person does.

```ts
import { actor, expect, playwright, test } from "@dusk/test-reporters/journey";
import { Effect } from "effect";

test("a seller and a buyer agree on a viewing date", ({ journey }) =>
    journey(
        Effect.gen(function* () {
            const seller = yield* actor("Seller");
            const buyer = yield* actor("Buyer");
            yield* seller.step(
                "Seller proposes a date inside the current rent period",
                () =>
                    Effect.gen(function* () {
                        yield* seller.goto("/listings/12/viewings");
                        yield* seller.click(
                            seller.page.getByRole("button", {
                                name: "Propose date",
                            }),
                        );
                        yield* playwright(() =>
                            expect(
                                seller.page.getByText("Proposal sent"),
                            ).toBeVisible(),
                        );
                    }),
            );
            yield* buyer.step("Buyer accepts the proposed date", () =>
                Effect.gen(function* () {
                    yield* buyer.goto("/viewings");
                    yield* buyer.click(
                        buyer.page.getByRole("button", { name: "Accept" }),
                    );
                    yield* playwright(() =>
                        expect(
                            buyer.page.getByText("Viewing booked"),
                        ).toBeVisible(),
                    );
                }),
            );
        }),
    ));
```

- `actor(name)` opens a browser context and page with the project's `use` options. The same name returns the same actor within an attempt.
- The `journeyContextCreated` fixture defaults to a no-op; override it with a `(context: BrowserContext) => void` callback to observe each actor context before its first page opens.
- `actor.newPage(name)` opens another page in the same context as a new actor. `actor.adoptPage(name, page)` registers a page the app opened, such as a popup.
- `actor.step(title, body)` runs `body` as a Playwright step owned by that actor. `step(title, body)` uses the enclosing step's actor, or the only actor.
- Actor actions such as `goto`, `click`, `fill` and `screenshot` return Effects and refuse a locator from another actor's page.
- `playwright(run)` wraps any Playwright promise as an Effect that fails with `PlaywrightError`.

Write step titles and step endings by the [journey rules](../../docs/agent/testing.md#prove-the-handoff).

### Failure capture

When an attempt fails, the journey attaches a screenshot of every open actor page and one trace. The journey traces the first actor's context unless the project's own `trace` setting already records that attempt.

### Recording with `DUSK_RECORD=1`

Run Playwright with `DUSK_RECORD=1` to film each actor. The browser launches with a 250 ms slow-motion delay, each step holds its final frame for 750 ms, and every actor page saves a clip with its start time. The report kind is `recording`. Recording needs Playwright's ffmpeg in the browser cache. The fixture forces Playwright's own `video` option off; only actor pages record.

### Errors

| Error                     | When                                                                                                                                                                        |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `JourneyActorError`       | An empty actor name or step title, a reused name for `newPage` or `adoptPage`, an ambiguous `step()` actor, an actor from another attempt, or a page that cannot be adopted |
| `JourneyActorTargetError` | An actor action got a locator from another actor's page                                                                                                                     |
| `PlaywrightError`         | A wrapped Playwright call failed. `cause` holds the original error.                                                                                                         |

A failure to save a screenshot, trace or clip fails the test with `Could not finish journey capture`.

## Prove a regression test

`dsp-prove` runs each selected test file on the base and the current checkout using Vitest's JSON reporter. It proves a file only when an assertion fails on base and the file passes on head. An empty run, load error or other error does not prove a regression.

```sh
pnpm exec dsp-prove --base origin/main --pkg @pkg/logic --config vitest.config.ts \
    --run 'pnpm --filter {pkg} exec vitest run --config {config} {files}'
```

By default it selects added or modified `*.test.ts` files in `base...HEAD`. Pass files after `--` to select them explicitly. `{files}` is required; `{pkg}` and `{config}` are filled from their matching options. The command must accept Vitest's `--reporter` and `--outputFile` flags and provide dependencies in both checkouts. The temporary base worktree receives only the selected test files. The current checkout, including uncommitted changes, is head. Exit 0 means every file is proven, 3 means at least one cannot run on base, 1 means another verdict failed, and 2 means setup failed.
