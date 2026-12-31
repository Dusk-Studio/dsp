# Sindri

`@dusk/sindri` runs the product's quality gate: `sindri quality`. It runs the product's own oxfmt, oxlint and Knip config, Sindri's import-graph checks and the product's commands, then applies counted exceptions and reports one result.

Sindri ships optional lint rules, an Effect compiler preset and a Knip preprocessor. The product owns `.oxfmtrc.json`, `.oxlintrc.json`, its Knip config and its TypeScript config. Sindri bundles the oxfmt, oxlint and Knip binaries it runs, spawning them through `process.execPath` so `sindri quality` runs under Bun without requiring `node` or `pnpm` on `PATH`. Oxlint defaults to syntax checks. Products can keep [type-aware lint](#counted-package-lint) alongside their compiler pass.

## Setup

Mount the shared packages as described in the [root README](../../README.md), then:

```sh
pnpm add -Dw '@dusk/sindri@workspace:*'
```

Add a root script `"quality": "sindri quality"`. With Turborepo, register `"//#quality": { "cache": false }`. Never make a command in `quality.commands` call `sindri quality`, because that recurses.

## Effect diagnostics

Opt in from the product root after mounting DSP. The preset is [the package tsconfig](tsconfig.effect.json). DSP's own root config adds file-specific exceptions for its existing tooling. Keep those local to DSP.

1. Pin `@effect/tsgo` to `0.67.1` in root devDependencies. Use `pnpm add -Dw -E @effect/tsgo@0.67.1` or the matching catalog entry. For Bun use `bun add -d -E @effect/tsgo@0.67.1`.
2. Extend `@dusk/sindri/tsconfig.effect.json` in the root tsconfig. With an existing framework config use `"extends": ["./tsconfig.framework.json", "@dusk/sindri/tsconfig.effect.json"]`. Inherit the result from each package. The override paths account for the standard `packages/dusk-shared/packages/sindri` mount. If Knip reports the native plugin name as unlisted, add `"ignoreDependencies": ["@effect/language-service"]` to Knip config. The compiler provides it.
3. Set the root `check:effect` script and each Effect workspace's `check` to `effect-tsgo tsrs --noEmit --pretty false`. Use `{ name: "typecheck", command: ["pnpm", "check:effect"], format: "tsc" }` in `quality.commands` (Bun uses `["bun", "run", "check:effect"]`). Include all source projects in the quality pass. Run `quality` in the CI gate and pre-push hook. DSP itself uses a single root `pnpm check` across all packages.
4. Copy the executable [tsgo launcher](../../.vscode/tsdk/tsgo) to the same path under the product root and merge [these VS Code settings](../../.vscode/settings.json). The launcher resolves the pinned platform binary from the product install. Restart the TypeScript server after changing the pin.

The preset includes the 86 reference errors and promotes the pinned compiler's remaining warning and suggestion defaults to errors. Only `error` and `off` appear. This covers service requirements, error channels, Schema decoders, reusable traced functions and impure globals. Under `apps/web`, Date, console, random, timers and fetch are allowed outside Effect. Their in-Effect checks stay on. Test files relax `effectFnOpportunity` and `globalJsonInEffect`. Specs and test support relax only the function check.

For an incremental rollout, measure with `pnpm check:effect` first. Use a product-local plugin override for the exact existing files and individual rules needing an exception. Remove each exception as its callers migrate. A new file inherits the strict preset.

### Preserve public Effect schemas in Knip

Set `"preprocessor": "@dusk/sindri/knip-schemas"` in the product's Knip config to keep exported schema values that consumers discover at runtime. If the config already has preprocessors, add it to the array. Sindri's Knip launcher honors the product config. This opens a native TypeScript snapshot only for export candidates and checks the Effect Schema type marker, including class and alias exports. Other unused exports, type issues and mixed duplicate groups still fail.

## Local paths

Set `git config core.hooksPath .githooks` in the product's root `prepare` script.
Add these executable shell hooks in the product when you bump DSP:

- `.githooks/pre-commit` runs `pnpm exec sindri quality --staged`.
- `.githooks/commit-msg` runs `pnpm exec sindri commit-msg "$1"`.

`sindri/local-path` rejects Linux and macOS home paths with a literal account
name and a trailing slash. It also rejects tilde paths with at least two
components and a non-hidden first directory. Use repo-relative paths or name
the checkout. Machine names, URLs, dot directories under tilde and placeholders
such as `/home/<user>/repo` are fine. For fixtures that need literal paths,
list exact repo-relative filenames in `quality.localPathExceptions`. Exceptions
only cover files. Inline comments cannot disable the rule.

Sindri checks added lines in the index for `--staged`, or against the chosen
base for `--changed`. Full runs use `TURBO_SCM_BASE` or the owner-cycle branch
comparison. Both working-tree modes include untracked files. Before the first commit, a full run checks every working file.

Shared CI checks PR titles, bodies and commit messages even on docs-only PRs.
Use the [separate metadata workflow](../../AGENTS.md#ci-checks) for `edited` and keep edits out of code CI. Until the split, keep `edited` on the existing caller.

## Changed-code checks

Set the product root script `"check:changed": "dsp-changed"` and run
`pnpm check:changed`. Refresh bin links with `pnpm install --force` after
the first pin bump. Run from the product root.

- Local runs compare the working tree with the merge base of `origin/main`
  and `HEAD`. They include staged, unstaged and untracked files and both
  sides of moves. DSP revision changes trigger full checks even when Git
  hides submodule changes. PRs use the event's base SHA if it is an ancestor of HEAD.
- Markdown anywhere and all files under `docs/` drop out before selection.
  A docs-only change exits before taking a heavy slot or running the package manager.
  Unrecognized root files do not select checks.
- For changes in `apps/*` or `packages/*`, `dsp-changed` detects `pnpm`
  (`pnpm-workspace.yaml` or `pnpm-lock.yaml`) or `bun` (`bun.lock` or
  `packageManager: "bun@..."`). In pnpm repos, pnpm lists the changed workspaces
  and their transitive dependents; in Bun repos, `changed.ts` reads root
  `package.json` `workspaces` (array or `{ packages }` object) and resolves
  transitive dependents directly with no `pnpm` on `PATH`. It runs Turbo
  `check --only` for those packages, then the root `lint:changed` script (falling back to `lint`) and `oxfmt --check` on their
  paths (`pnpm`/`pnpm exec` or `bun run`/`bun x`). If the root depends on one,
  it also runs the root `check:effect` script when defined, falling back to `tsc --noEmit`, and includes `scripts/`.
- Root Vitest runs through `test:unit` with selected directories and
  `--changed <base> --passWithNoTests`. Use `dsp-changed --turbo` when
  workspaces each expose a Vitest `test:unit` task. Shared test support,
  fixtures, setup, runtime composition, package config and deleted files
  remove the Vitest filter for all affected packages.
- Workspace manifests, lockfiles (`pnpm-lock.yaml`, `bun.lock`), shared config,
  scripts, tests, tooling, patches, CI workflows, Git hooks, DSP pins and
  unknown workspaces run `quality` and `test:unit` without filters. Missing
  history, failed workspace selection and rejected tree proofs also widen the
  run. Pushes always run in full. Vitest cannot trace SQL-only dependencies.

For a custom command, run the product script under `dsp-heavy` and call
`checkChanged` from `@dusk/sindri/changed`. Pass `units: "turbo"` for
workspace tasks. When the root consumes an affected workspace, Turbo mode
runs the full root `pnpm test:unit` command so root tests run too. Supply `intact(name)` for tasks such as `node --test`
that cannot take Vitest flags. A synchronous `checks(plan)` replaces the
static checks. It must throw on failure. Use it when the product has its
own generation, lint or typecheck commands.

CI can call `changedPlan()` alone. Before installation, import the mounted
`packages/sindri/changed.ts` by relative path. Both entry points take
`ignore(file)`, `fullWorkspace(file)` and `fullPackage(file)` predicates
for product-specific paths. Markdown and docs always drop out first.

In a mixed workspace, the stock `dsp-changed` CLI can skip a change confined
to `native/src/lib.rs`. Pass the same product policy to `changedPlan` in CI
and `checkChanged` in a local script. For Rust sources, start with
`{ fullWorkspace: (file) => file.endsWith(".rs") }`. Include the product's
manifests, lockfiles and other build inputs in that predicate too. A full
local run calls the root `quality` and `test:unit` scripts by default.
Those scripts must run the native checks.

A plan with `full: true` means every suite runs without selection. Otherwise
`files` contains relevant paths, `packages` holds workspace names and relative
paths, `root` marks a root consumer, and `base` is the comparison SHA.
Skip empty selections. Pass `vitest` as arguments only to Vitest tasks.
An empty argument list runs the whole selected package. Products own DB
and browser selection, sharding, extra test owners and environment setup.

### Counted package lint

To apply `quality.exceptions` to narrow `checkChanged` runs, add this script to the product root after updating the DSP pin.

```json
{
    "scripts": {
        "lint:changed": "sindri lint"
    }
}
```

Local and PR runs pass the affected directories to this script. Keep the existing `lint` script for direct use. Products with a custom `checks(plan)` or a separate CI selector can call the same command with the selected paths. Use `quality` for full plans and skip empty plans.

```sh
pnpm exec sindri lint packages/lib apps/web --json
bun run lint:changed packages/lib apps/web
```

Use `--` before paths that start with a dash. For example, `sindri lint -- packages -h` treats `-h` as a path and takes a heavy slot. `sindri lint -h` prints help without waiting for a slot.

Give `sindri lint` one or more literal files or directories relative to the Git root. It checks tracked and non-ignored untracked source files under those paths, including unchanged files. Only Oxlint runs. Its counts apply per rule and file. New errors and stale counts fail the pass. Files outside the selection, deleted files and files Oxlint ignores cannot generate stale counts here. Keep the full quality gate to catch obsolete entries elsewhere. The same [output and exit codes](#output-and-exit-codes) apply. The command takes a heavy slot and reuses an inherited one.

Both `sindri lint` and `sindri quality` discover the product's Oxlint config. Keep `options.typeAware: true` there and install `oxlint-tsgolint` at the product root for type-aware rules. If the existing script passes `--type-aware` instead, set `quality.oxlint.typeAware: true` in `sindri.config.ts` so both Sindri commands pass it. Keep any other script-specific checks in the product's workflow.

Oxlint allows `options.reportUnusedDisableDirectives` only at the workspace root. DSP can be mounted under another workspace, so it sets `quality.oxlint.reportUnusedDisableDirectives: "error"` in its own Sindri config. This passes the equivalent CLI flag in both gates. Products can keep the option in their root Oxlint config.

## Heavy local checks

Wrap local test, typecheck and build runs with `pnpm exec dsp-heavy <cmd> [args…]`,
for example `pnpm exec dsp-heavy pnpm test:unit`. `@dusk/sindri` ships the bin.
Leaf scripts can be wrapped too; Sindri's Knip check resolves the wrapped binary.
Turbo callers must include `DSP_HEAVY_ACTIVE`, `DSP_HEAVY_SLOTS`,
`DSP_HEAVY_REPO_SLOTS` and `XDG_CACHE_HOME` in `turbo.json`'s
`globalPassThroughEnv`; strict env mode otherwise strips the
inherited slot and cache settings, so wrapped leaves can deadlock behind their parent.
After a submodule re-pin adds this bin, run `pnpm install --force` from the product
root to refresh workspace bin links.

`sindri quality` and `sindri lint` take a slot automatically. Children reuse an inherited slot.
Full suites belong in CI.

Jobs share three slots per host user under `${XDG_CACHE_HOME:-~/.cache}/dsp-heavy/slot-<i>`.
Keep the same cache directory across callers. Set the host cap once by writing a
positive integer to `${XDG_CACHE_HOME:-~/.cache}/dsp-heavy/slots`; when absent,
it defaults to three. Every caller scans the same host pool. `DSP_HEAVY_SLOTS`
can lower the caller's repo cap; `0` leaves it at the repo cap. Each repo also has
a cap: `DSP_HEAVY_REPO_SLOTS`, a positive
integer that defaults to `max(1, total slots - 1)`. With three host slots, one repo
can hold two, so another repo can use the third. Repo identity is the absolute Git
common directory; linked worktrees share a cap. Outside Git, identity is the cwd.
Repo locks live under `dsp-heavy/repos/<sha256-of-repo-id>/slot-<i>`. Jobs acquire a
repo slot before a host slot and hold both for the command lifetime.
With `CI=true`, unset or empty means unlimited; an explicit positive count still
limits CI through the shared host pool. CI unlimited runs bypass both caps. Slots use Linux `flock` and Bash >=5.1.
A waiting job names the repo cap or global pool and reports that pool's holders
once, then blocks without polling. Slot files hold best-effort PID and command
info, not ownership. The wrapper alone holds the lock descriptors, forwards signals,
waits for the command and returns its exit status. The command and its descendants
never inherit the locks. Both slots free when the command exits or the wrapper dies.

## Config

Sindri imports `sindri.config.ts` from the Git root, even when run from a nested directory.

```ts
import { defineSindriConfig } from "@dusk/sindri";

export default defineSindriConfig({
    project: { name: "my-product" },
    source: {
        // Ordered from highest to lowest. Same-layer imports are allowed.
        layers: [
            { name: "transport", files: ["apps/**"] },
            { name: "modules", files: ["packages/logic/modules/**"] },
            { name: "domains", files: ["packages/logic/domains/**"] },
            { name: "core", files: ["packages/logic/core/**"] },
        ],
        roots: ["packages/logic"],
        owners: ["packages/logic/domains/*", "packages/logic/modules/*"],
        restricted: [{ module: "$env/**", allow: ["packages/settings/**"] }],
        generated: ["packages/dusk-shared/**", "**/.svelte-kit/**"],
        exports: true,
    },
    quality: {
        commands: [
            {
                name: "typecheck",
                command: ["pnpm", "exec", "tsc", "--noEmit", "--pretty", "false"],
                format: "tsc",
            },
            {
                name: "svelte-check",
                command: [
                    "pnpm",
                    "--filter",
                    "app",
                    "exec",
                    "svelte-check",
                    "--output",
                    "machine-verbose",
                ],
                format: "svelte-check",
            },
        ],
        exceptions: [
            {
                rule: "oxlint/dusk/no-type-assertion",
                files: { "src/codec.ts": 2 },
                reason: "Runtime boundary decoded by the caller.",
            },
        ],
    },
});
```

`project.name` is required. `source` and `quality` are optional. Unknown keys fail.

### `source`: import-graph checks

The graph checks run only when `source` sets `layers`, `roots`, `owners`, `restricted` or `exports: true`. Paths are repository-relative globs. Sindri parses imports with `oxc-parser` and resolves them with `oxc-resolver`, so tsconfig path aliases and package `exports` resolve the way the build does.

| Setting      | Finding                    | Rule                                                                                                                                                                                                            |
| ------------ | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `layers`     | `sindri/layer-direction`   | A file may import its own layer or a lower one. `mayImport` lists higher layers a layer may also import. A test file may import any layer inside its own package. A file matching two layers is a config error. |
| `roots`      | `sindri/owner-cycle`       | Every directory at or below a matching root owns its direct files unless an explicit owner claims them.                                                                                                         |
| `owners`     | `sindri/owner-cycle`       | Each matching directory owns its whole subtree, even outside `roots`. Two explicit owners for one file are a config error.                                                                                      |
| `restricted` | `sindri/restricted-module` | Only files matching `allow` may import a module matching `module`.                                                                                                                                              |
| `exports`    | `sindri/exports`           | An import into another workspace package must go through that package's `exports` map.                                                                                                                          |

`generated` lists files the graph checks skip. Sindri reads no imports from them, and the layer, owner and exports checks ignore imports into them.

### Adopt owner-cycle checks

Set `source.roots: ["packages/logic"]` to check every directory in that package, including `runtime`, `core` and new directories. No `owners` list is required. Keep `owners` for directories such as `modules/*` that form one unit with their descendants. Sindri skips imports from test files and reports each import between owners in the same strongly connected component at its own line.

From the Git root, capture the current cycles once and commit the file with the config. Keep the file even when empty.

```sh
pnpm exec sindri owner-cycles > .sindri-owner-cycles
git add .sindri-owner-cycles sindri.config.ts
pnpm exec sindri quality
```

Each line is one JSON pair of repository-relative paths, importer first and resolved target second. Repeated imports need repeated lines. Moving a line within a file is free. Adding a cyclic import fails even inside an existing component. Switching targets also fails. Counted exceptions cannot cover `sindri/owner-cycle`.

Delete stale lines in the same change that breaks a cycle. Sindri rejects additions against `HEAD` and the merge base with `origin/main` (first parent if unavailable). GitHub Actions uses the first parent in place of the merge base. A shallow checkout without that parent must fetch the comparison commit and set `TURBO_SCM_BASE` to it. Sindri also checks `--base` or `TURBO_SCM_BASE` when set. The reusable workflow checks out the PR merge commit and its parents. Other CI callers must supply the comparison commit in `TURBO_SCM_BASE` and fetch it. Partial runs report all owner cycles and baseline violations because a resolver change can create a cycle in untouched files.

### `quality.commands`

Each entry has a `name` and a `command` argument array. Sindri runs each command once from the Git root, with no shell, in every mode. A nonzero exit is a violation reported as `[<name>/exit]`. Put typechecks, `svelte-check`, `astro check` and code generation checks here.

An optional `format` parses file diagnostics from failed commands. Set `format: "tsc"` with `tsc --pretty false` and run the compiler from the Git root so relative paths resolve correctly. Set `format: "svelte-check"` with `svelte-check --output machine-verbose`. Sindri resolves its paths against the workspace in the output. The command keeps control of its exit code, including whether warnings fail the check.

Each parsed diagnostic uses the configured command name as `tool`, the checker code as `rule` (`error` or `warning` when Svelte provides no code), a repository-relative `file`, and one-based `line` and `column`. Output not represented as diagnostics stays on the command violation. Without a format, the violation carries raw stdout followed by stderr. Violation output is capped at 64 KiB of UTF-8, including the truncation marker.

Commands always check the whole product, even in `--changed` and `--staged` runs, and exceptions cannot cover them.

### `quality.exceptions`

An exception is `{ rule, files, reason }`. `rule` is the finding's `tool/rule`, such as `oxlint/eslint/no-restricted-imports`, `knip/exports` or `sindri/layer-direction`. `files` maps exact repository-relative paths to the number of findings allowed in that file. Globs, absolute paths, `.` and `..` segments, empty maps and zero counts are config errors.

The count must match exactly:

- Findings above the count remain in the report, in source order.
- Fewer findings reports `sindri/exception-count`. Lower the count in the change that removes findings, and remove a file once it reaches zero.

Sindri skips the count check for a tool that failed in that run.

## Optional oxlint plugin

Merge the following into the product's `.oxlintrc.json`. Drop the example override for a clean project. Otherwise replace the path and count with each legacy file's measured total. Every new file starts at zero. Lower the count as calls disappear and remove the override at zero. To also reject stale counts use [Sindri counted exceptions](#qualityexceptions) in place of Oxlint overrides.

```json
{
    "rules": {
        "dusk/no-dom-test-environment": "error",
        "dusk/no-frame-waits-in-browser-tests": "error",
        "dusk/no-inline-schema-compile": "error",
        "dusk/no-low-value-comments": "error",
        "dusk/no-manual-effect-runtime-in-tests": "error",
        "dusk/no-polling-loop-in-tests": "error",
        "dusk/no-real-time-wait-in-tests": "error",
        "dusk/no-test-in-loop": "error",
        "dusk/no-test-timeout-or-unreasoned-skip": "error",
        "dusk/no-wall-clock-in-tests": "error",
        "dusk/prefer-catch-tags": "error",
        "dusk/prefer-effect-fn": "error",
        "dusk/require-disposable-render": "error",
        "dusk/require-suppression-reason": "error"
    },
    "jsPlugins": [
        {
            "name": "dusk",
            "specifier": "@dusk/sindri/oxlint-plugin"
        }
    ],
    "options": {
        "reportUnusedDisableDirectives": "error"
    },
    "overrides": [
        {
            "files": ["tests/legacy.test.ts"],
            "rules": {
                "dusk/no-manual-effect-runtime-in-tests": [
                    "error",
                    {
                        "maxOccurrences": 2
                    }
                ]
            }
        }
    ]
}
```

Paths in options are globs relative to the oxlint working directory. Test rules cover `*.test.*`, `*.spec.*`, and files under `test/`, `tests/`, or `__tests__/`.

- `dusk/prefer-effect-fn`: use `Effect.fn` for reusable functions that return `Effect.gen`.
- `dusk/prefer-catch-tags`: use `Effect.catchTags` in place of `catchTag`.
- `dusk/no-global-process-runtime`: keep `Effect.run*` and `ManagedRuntime.make` in paths listed by `allow`.
- `dusk/no-manual-effect-runtime-in-tests`: use `@effect/vitest` and test layers. `maxOccurrences` sets the per-file limit. Existing `ceilings` maps still apply to matching globs. The tighter limit wins when both are set.
- `dusk/no-wall-clock-in-tests`: use a controlled clock.
- `dusk/no-real-time-wait-in-tests`: wait for a milestone or a locator assertion. Playwright `waitForTimeout` sleeps fail. An Effect sleep needs a clock driver in the same test.
- `dusk/no-polling-loop-in-tests`: wait for a signal instead of polling.
- `dusk/no-test-timeout-or-unreasoned-skip`: remove per-test timeouts and retries, including named options and Playwright `test.setTimeout`, `test.slow` and `test.describe.configure` timeout or retries. Locator deadlines and project defaults stay available. Place `// quarantine: #1234 <why>` immediately above a skipped, focused or todo registration. A bare issue number fails. CI still rejects focused tests.
- `dusk/no-test-in-loop`: use `.each` for generated Vitest cases. Direct imports from `node:test` and Playwright can loop. For Playwright fixture modules use `"dusk/no-test-in-loop": ["error", { "playwright": ["tests/e2e/**/*.spec.ts"] }]`. Direct Vitest imports still require `.each`.
- `dusk/no-dom-test-environment`: remove environment pragmas, jsdom or happy-dom imports and emulator `test.environment` settings in Vite and Vitest configs, including named configs like `vitest.unit.config.ts`. Run browser behavior in Chromium.
- `dusk/no-frame-waits-in-browser-tests`: wait for observable UI state. Browser tests reject frame, transition and timer waits.
- `dusk/require-disposable-render`: acquire the screen with `await using screen = await render(...)`. Keep fixtures test-local and dispatch real input outside `act`. Both browser rules apply to `*.browser.test.*` and `*.browser.spec.*`.
- `dusk/no-inline-schema-compile`: hoist immediately applied static schema codecs to module scope. Runtime-selected schemas can stay local.
- `dusk/no-low-value-comments`: remove dividers, test narration and comments that repeat the next declaration.
- `dusk/require-suppression-reason`: end lint disables, TypeScript suppressions and `@effect-diagnostics` directives with `-- reason`. The paired Oxlint option also rejects unused disables.
- `dusk/no-raw-insert-outside-persistence-tests`: use the owning workflow; `allow` lists persistence test paths.
- `dusk/no-vi-mock-own-module`: avoid mocking relative modules; `ownPrefixes` lists package prefixes owned by the project.
- `dusk/no-type-assertion`: disallow type assertions (`as T` and `<T>x`) except `as const`; use `oxlint-disable-next-line dusk/no-type-assertion -- <reason>` or Sindri counted exceptions for justified runtime boundaries.

## Lint rules belong to the product

Products declare bans in their own `.oxlintrc.json` with `no-restricted-imports`. For example, ban Zod everywhere and the OpenTelemetry SDK outside the observability package:

```json
{
    "options": { "typeAware": false, "typeCheck": false },
    "rules": {
        "no-restricted-imports": [
            "error",
            {
                "paths": [{ "name": "zod", "message": "Use effect/Schema." }],
                "patterns": [
                    { "group": ["zod/*"], "message": "Use effect/Schema." },
                    {
                        "group": [
                            "@opentelemetry/sdk-*",
                            "@opentelemetry/auto-instrumentations-*"
                        ],
                        "message": "Only packages/observability boots the SDK."
                    }
                ]
            }
        ]
    },
    "overrides": [
        {
            "files": ["packages/observability/**"],
            "rules": {
                "no-restricted-imports": [
                    "error",
                    {
                        "paths": [
                            { "name": "zod", "message": "Use effect/Schema." }
                        ],
                        "patterns": [
                            {
                                "group": ["zod/*"],
                                "message": "Use effect/Schema."
                            }
                        ]
                    }
                ]
            }
        }
    ]
}
```

These findings report as `oxlint/eslint/no-restricted-imports`. This example runs syntax-only (`"typeAware": false, "typeCheck": false`); enable `dusk/no-type-assertion` for type assertions and enforce type-dependent Effect diagnostics in `effect-tsgo`.

## Run

```sh
pnpm exec sindri quality
pnpm exec sindri quality --changed --base main
pnpm exec sindri quality --staged --json
pnpm exec sindri quality --json-file .reports/sindri.json
```

| Mode           | Selected files                                                        |
| -------------- | --------------------------------------------------------------------- |
| full (no flag) | Every tracked and untracked, non-ignored file                         |
| `--changed`    | Files changed against `--base` (default `HEAD`), plus untracked files |
| `--staged`     | Files staged in the Git index                                         |

Every `quality` mode runs every tool on the whole workspace. Selection filters findings from Oxfmt, Oxlint, Knip and the import graph after exceptions apply, except for owner cycles. Command diagnostics still report across the whole workspace, and a broken tool config fails a partial run. Sindri ignores `node_modules` and `.codex` directories.

Each tool and configured command has 20 minutes to finish. A run past that limit counts as a tool failure.

`--changed` and `--staged` cannot be combined. `--base` requires `--changed`. Except for the local path check, staged mode reads files from the working tree, so unstaged edits to a staged file are checked as they stand on disk.

## Output and exit codes

Human output prints `file:line [tool/rule] message` with a column when available, an import chain for graph findings, command violations, tool failures on stderr, a count line and the checks that ran.

`--json-file <path>` writes the same report or error document as `--json` and keeps the normal human logs. Once Sindri has parsed the flags, errors such as conflicting modes also go to the requested file. Relative paths start at the invocation directory. Sindri creates missing parent directories and overwrites the file. The flags can be combined to write JSON to both the file and stdout. A write failure exits 2.

`--json` prints one document to stdout:

```json
{
    "diagnostics": [
        {
            "checkKey": "builtin:sindri",
            "tool": "sindri",
            "rule": "layer-direction",
            "file": "packages/logic/core/example.ts",
            "line": 1,
            "message": "core may not import modules",
            "importChain": [
                "packages/logic/core/example.ts",
                "packages/logic/modules/example.ts"
            ]
        }
    ],
    "commandViolations": [
        {
            "checkKey": "command:ef9b0873702ba8b5823e4d1017a704f25a384ca350bb93441e7ed1ba1396a2a3:1",
            "name": "typecheck",
            "code": 2,
            "output": "..."
        }
    ],
    "toolFailures": [],
    "exceptionCount": 1,
    "checks": ["oxfmt", "oxlint", "knip", "sindri", "typecheck"],
    "checkRuns": [
        {
            "checkKey": "builtin:oxfmt",
            "name": "oxfmt",
            "startedAt": "2026-12-06T08:00:00.001Z",
            "finishedAt": "2026-12-06T08:00:00.050Z"
        },
        {
            "checkKey": "builtin:oxlint",
            "name": "oxlint",
            "startedAt": "2026-12-06T08:00:00.001Z",
            "finishedAt": "2026-12-06T08:00:00.078Z"
        },
        {
            "checkKey": "builtin:knip",
            "name": "knip",
            "startedAt": "2026-12-06T08:00:00.001Z",
            "finishedAt": "2026-12-06T08:00:00.400Z"
        },
        {
            "checkKey": "builtin:sindri",
            "name": "sindri",
            "startedAt": "2026-12-06T08:00:00.001Z",
            "finishedAt": "2026-12-06T08:00:00.452Z"
        },
        {
            "checkKey": "command:ef9b0873702ba8b5823e4d1017a704f25a384ca350bb93441e7ed1ba1396a2a3:1",
            "name": "typecheck",
            "startedAt": "2026-12-06T08:00:00.050Z",
            "finishedAt": "2026-12-06T08:00:00.451Z"
        }
    ]
}
```

`checkRuns` lists every check that ran, including passing checks and checks that failed to start. Each has a unique, nonempty `checkKey` and a display `name`. Diagnostics, command violations and tool failures each carry the producing check's `checkKey`. `builtin:sindri` covers local paths, graph findings and counted exceptions. The legacy `checks` array remains the display list printed by the CLI.

Each check has `startedAt` and `finishedAt` in UTC ISO 8601 with millisecond precision. Timing starts when Sindri begins the check, including a failed launch attempt, and ends when it has the result or tool failure. `builtin:sindri` runs from the start of the local path check through exception evaluation.

Treat keys as opaque strings. Built-in keys are `builtin:<name>`. Command keys are `command:<sha256>:<occurrence>`. Sindri hashes the JSON array of the configured name, argument array and format, with `null` for an omitted format. The one-based occurrence separates identical entries. Moving a distinct entry, changing the run mode or repeating the run keeps its key. Changing the name, arguments or format gives a command a new key.

| Exit | Meaning                                                                                      |
| ---- | -------------------------------------------------------------------------------------------- |
| 0    | Clean, or `--help`                                                                           |
| 1    | Findings or command violations                                                               |
| 2    | A tool failure, a config error, a usage error or a crash. A tool failure wins over findings. |
| 130  | Interrupted by SIGINT or SIGTERM                                                             |

Oxlint warnings remain in the report but do not cause exit 1. Errors cause exit 1. Oxlint exit 1 with a decoded report counts as findings. A diagnostic with a null or missing line uses line 1. Partial runs filter decoded findings to the selected paths; findings outside those paths do not fail the run.

A tool failure means a tool exited unexpectedly or printed a report Sindri could not decode, such as an invalid `.oxlintrc.json`. On exit 2 without a report, `--json` prints `{ "error": { "code", "message", "file"?, "path"? } }`. `code` is `CONFIG_ERROR`, `USAGE_ERROR` or `EXECUTION_ERROR`. A config error names the config file and the field path, such as `<root>/sindri.config.ts:quality.exceptions[0].files: expected at least one counted file`.

## API

`defineSindriConfig(config)` types a config file. `loadSindriConfig(start?)` finds and validates the Git root's config and yields `{ root, file, config }`. `validateSindriConfig(value, file)` validates an in-memory value. Both fail with `ConfigError`. `SindriConfig` is the authoring type. `ValidatedSindriConfig` and `SindriContext` carry decoded defaults.
