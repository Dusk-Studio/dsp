# Shared packages

This repository owns shared test and tooling packages. Products mount it as a git submodule and add `<submodule>/packages/*` to their `pnpm-workspace.yaml`. Packages ship TypeScript source through workspace resolution. Inside a product, run pnpm from the product root, never inside the mounted submodule.

Changes to this repository come from Dusk's Dawn session. Product agents read it and return needed changes to Dusk; products bump their submodule pin once a change lands. Keep product settings, seeds, service tags, and request runners in the product repositories. Products are greenfield: a change replaces the old behavior outright, with no compatibility shims, deprecated aliases, dual code paths or old-format readers, and consumers update to the new API when they bump the pin. Keep each package focused on its approved scope.

A capability one product needs lands in that product. It moves into this repository only when a second product needs it as-is, because shared code built for one caller grows options and policy no other product wants.

Use Node >=26 and pnpm 12.4.2. Run these commands from the repository root:

- `pnpm install`
- `pnpm check`
- `pnpm fmt` or `pnpm fmt:check`
- `heim env run dusk-shared/dev -- pnpm test:unit`
- `heim env run dusk-shared/dev -- pnpm test:db`, with the local test environment set as described in README.md
- `heim env run dusk-shared/dev -- pnpm test`, for both test suites

Test harnesses use only `TEST_DATABASE_URL`. Its role owns the template, can create and drop databases, and can terminate sessions on the template.

Database self-tests may create or modify only `dusk_shared_test` and databases named `dusk_shared_test_*` on loopback (`localhost:5432` or `127.0.0.1:5432`), such as worker copies and scenario fixtures. They flush Redis databases from the `REDIS_URL` index upward; point it at a dedicated Redis. Credentials stay outside tracked files. Product owners handle changes in their repositories; shared-package work belongs here.

## How we work here

- Every product's CI and packages pin DSP, so a change here lands in every repo on its next bump. Don't escalate a call the code or this file already settles. Ship as few PRs as possible: one PR per feature or per round of fixes. Follow-up fixes, doc updates and one-line changes go on the open PR instead of a new one. Keep at most two PRs open in this repo at a time.
- DSP is internal tooling. Build the smallest change that works, with focused tests. Review for real bugs: wrong behavior, leaked secrets, broken safety rules and crashes. Skip product-grade polish.
- A change that alters behavior updates the doc that owns that behavior in the same commit or PR. The table below names each owner.
- Run whole-suite checks such as `pnpm test` once at the end of a large change, not between steps.

## Heavy local checks

Wrap local test, typecheck and build runs with `pnpm exec dsp-heavy <cmd> [args…]`,
for example `pnpm exec dsp-heavy pnpm test:unit`. `@dusk/sindri` ships the bin.
Leaf scripts can be wrapped too; Sindri's Knip check resolves the wrapped binary.
Turbo callers must include `DSP_HEAVY_ACTIVE`, `DSP_HEAVY_SLOTS`,
`DSP_HEAVY_REPO_SLOTS` and `XDG_CACHE_HOME` in `turbo.json`'s
`globalPassThroughEnv`; strict env mode otherwise strips the
inherited slot and cache settings, so wrapped leaves can deadlock behind their parent.
`sindri quality` takes a slot automatically; children reuse an inherited slot.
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

## Read before you touch

| Topic                                                                  | Read first                                              |
| ---------------------------------------------------------------------- | ------------------------------------------------------- |
| Isolated local worktree dev stacks, generated login state              | [Dev stacks](packages/dev-stack/README.md)              |
| Mounting DSP in a product, commands, test environment                  | [README](README.md)                                     |
| `sindri quality`, import-graph checks, counted exceptions              | [Sindri](packages/sindri/README.md)                     |
| `mimir.json`, the `.reports/` folder contract                          | [Test artifacts](packages/test-artifacts/README.md)     |
| Vitest and Playwright reporters, journeys                              | [Test reporters](packages/test-reporters/README.md)     |
| Worker databases, Redis claims, table resets, Vitest presets           | [Test DB](packages/test-db/README.md)                   |
| Request, cookie and TOTP helpers, fakes, SvelteKit test-route guards   | [Test browser](packages/test-browser/README.md)         |
| Deterministic clock and ID layer                                       | [Test Effect](packages/test-effect/README.md)           |
| Property checks, replay commands, boundary probes                      | [Test property](packages/test-property/README.md)       |
| Drizzle and raw SQL on one Effect transaction                          | [Drizzle Effect](packages/drizzle-effect/README.md)     |
| Agent doctrine shipped to products: stack rules, review, approvability | [Shared agent docs](docs/agent/README.md) and its pages |
| CI jobs, the reusable workflow, change selection                       | [CI checks](#ci-checks) below                           |

## CI checks

CI scope comes from changed paths. `scripts/ci.mjs` runs affected test packages, and Markdown-only changes skip installation and checks. Risk labels never select a CI lane.

Keep PR text edits out of code CI. DSP runs [PR metadata](.github/workflows/pr-metadata.yml) in its own concurrency group to check titles, bodies and commit messages for local paths, even on Markdown-only PRs. Product callers pin all reusable workflows to the DSP submodule commit. Fork PRs never receive Turbo cache credentials.

1. Add a separate workflow on `pull_request` types `[opened, synchronize, reopened, ready_for_review, edited]`. Call `Dusk-Studio/dsp/.github/workflows/pr-metadata.yml@<pin>` with `contents: read`. Keep its concurrency separate from CI.
2. Set `separate-pr-metadata: true` in [ci.yml](.github/workflows/ci.yml) and remove `edited` from its triggers. Keep `[opened, synchronize, reopened, ready_for_review]` and pushes to integration branches. Until the split, keep `edited` in CI. The reusable workflow calls the metadata check itself by default.
3. Require the metadata job and the single code check `ci / Check` in branch protection (the prefix is the caller job name). `Check` uses `always()` so a cancellation or unexplained skip fails the check. It requires preparation and every selected gate, plan, shard and fan-in. Add new verification jobs to its `needs` and selection logic. Docs-only changes, confirmed tree reuse, tool mode, drafts, empty selections and alternative cache routes can skip only their corresponding jobs.

Tool repos set `tool-mode: true` and supply `pnpm ci:gate` and `pnpm ci:db`. Tool mode runs one gate job and Mimir submission. Product mode has gate, DB, browser and unit shards (running in parallel with gate even when `unit-shards` is 1). Preserve the shard and cache contracts when changing their selection.

DSP allows `pull_request_target` only for `.github/workflows/pr-size.yml` through
the repository Actions policy in `.github/actions-policies/pr-size.json`. GitHub
blocks this event by default on public repositories. Apply the policy with
`gh api --method POST repos/Dusk-Studio/dsp/actions/policies --input .github/actions-policies/pr-size.json`
when provisioning the repository; update the existing policy by ID thereafter.
The labeler runs on a fresh Blacksmith VM, checks out only the trusted base and reads PR commits as passive Git data. Never execute PR code in this job.

DSP owns the one [review policy](docs/agent/review.md). Products keep only decision-code hints. See `.github/workflows/pr-size.yml` for effective-line size labels.

Mimir CI submissions always go to `https://mimir.infuturistic.com`. Omit `mimir-url` in callers. If supplied, it must match that origin exactly, with an optional trailing slash. The submission job rejects other destinations before fetching the ingest key.

Mimir submission runs inline by default. `Check` excludes tree marking, Mimir staging and delivery. A failed Mimir upload leaves verification intact. If the tree proof report cannot be uploaded, the push runs full CI. Required shard handoffs and credential cleanup still fail the job on error.

To report after CI, set `submit-mimir-results: false` on the CI call and add a separate `workflow_run: completed` caller like [.github/workflows/mimir.yml](.github/workflows/mimir.yml). Products accept same-repository CI runs, including failed runs and PRs. Pass the triggering run ID as `mimir-run-id` to skip verification and read that attempt's voyager0 handoffs. The reporter checks out only trusted DSP code and preserves the source jobs, branch and DSP revision. Rerun the reporting workflow to retry delivery.

Callers supply `runner` and `postgres`. Use the caller's Blacksmith label for `runner` (it must give each job a fresh, ephemeral VM). Optional `gate-runner`, `unit-runner`, `db-runner`, and `browser-runner` override `runner` per heavy job group. The prepare job always validates labels on `blacksmith-4vcpu-ubuntu-2404-arm`, including for Mimir-only calls. Empty `runner` or `light-runner` inputs and labels outside `blacksmith-*` fail before dispatch. Empty optional overrides inherit `runner`. Fan-in (`browser`, `unit`, aggregate `db`), `mark-tree`, and OIDC Mimir submission jobs run on `light-runner` (default `blacksmith-4vcpu-ubuntu-2404-arm`). The Blacksmith GitHub App must cover the caller repository. For public repositories such as DSP, enable `Public repositories on runner groups` in the organization's Blacksmith settings. Blacksmith reapplies that setting to GitHub every three hours, so edits made only in GitHub revert.

`tree-proof` emits all shard matrices so `unit-shard`, `db-shard`, and (when no `browser-plan-command` or `browser-build-command` is set) `browser-shard` start without separate plan jobs; on direct pushes with no merged PR, it short-circuits via the GitHub API without checking out the repo. `package-manager` defaults to `pnpm` and accepts `pnpm` or `bun` (validated in `tree-proof`). In `bun` mode, caller jobs skip `setup-pnpm`, `setup-node`, and `check-pnpm-store`, pin Bun via `bun-version` (or `bun-version-file: package.json` when omitted), cache `~/.bun/install/cache` keyed on `bun.lock`, run `bun install --frozen-lockfile` and `bun run ci:<stage>`, validate browser build symlinks with `bun`, and read the Playwright version from `bun.lock`. Optional `node-version` (allowed only when `package-manager: bun`) installs Node with `package-manager-cache: false` and includes `node --version` in `DSP_CI_TEST_RUNTIME` for Bun callers that run Node-only specialist tools such as Vitest `dbPreset` (`pool: "forks"`) or Playwright. `skip-docs-only` (default `true`) skips test and Mimir jobs when every changed file is Markdown (`.md`). `turbo-remote-cache` defaults to `true` (pass `turbo-remote-cache: false` to opt out). When enabled on pushes and same-repo PRs, every job that runs Turbo (`gate-cache`, `plan-cache` for `browser-build-command`, `unit-shard-cache`, `db-shard-cache`, `db-cache`, `browser-shard-cache`) fetches its `turbo-cache/prod` credentials in one OIDC `Infisical/secrets-action` call to `.git/dsp-cache-env/secrets.env` (deleted before running caller code) and gets read+write voyager0 cache credentials (`local:rw,remote:rw`; write-only mode is not supported), while fork PRs stay on the uncached jobs without OIDC credentials. Cross-runner fan-in handoffs (`unit-results`, `db-results`, `browser-blob`, `mimir`) likewise fetch voyager0 credentials in one OIDC call to `.git/dsp-handoff-env/secrets.env` (with `always()` cleanup) and are stored as sha256-verified zip blobs on voyager0 (`/v8/artifacts/{hash}`, keyed by repo, run ID, attempt, and job) with a one-line `DSP_HANDOFF_VOYAGER` job-log receipt and confined zip extraction. `browser-selection: empty` skips `plan`, `plan-cache`, and browser shards on pushes as well as PRs while `browser` summarizes and succeeds; if every browser shard writes `ci-reports/browser-blob/dsp-ci-browser-replayed.txt`, or if a browser shard fails, `browser` skips checkout, runtime setup, and `ci:browser:merge`. By default, `browser` merges reports with a shallow checkout (`fetch-depth: 1`, `submodules: recursive`) and installs Bun only in `bun` mode. Browser reports merge only after the preceding steps and browser shards succeed. A failed shard still fails the browser job even if report restoration failed. If `postgres-image` is omitted or empty, it defaults to `postgres:18`, which matches production. Use it to select a Postgres image with extensions the caller needs. `browser-shards`, `unit-shards`, and `db-shards` default to 1 and accept integers from 1 to 256, the GitHub matrix limit. DSP uses 1 for all three. `db-timeout-minutes` sets the timeout for each DB shard job, the `db` job, or the combined tool-mode `gate` job, defaulting to 30. Set `browser-merge-command` to run a standalone Bash merge command without submodules or package-manager setup. With `postgres: true`, tool-mode gate, DB jobs/shards, and browser shards each get their own IPv4 loopback (`127.0.0.1`) Postgres and Redis 7 through `TEST_DATABASE_URL` and `REDIS_URL`; product-mode gate and unit shards skip service containers. Caller scripts select packages and run tests. Outside tool mode, they also install locked dependencies. Product callers pin `.github/workflows/reusable-ci.yml` and the DSP submodule to the same DSP commit in one change.

Use Conventional Commits: `type(scope): imperative summary`, under 72 characters. For meaningful changes, add a blank line and bullets stating what changed and why. Commit messages contain the subject and, when needed, the change bullets. An implementer working under the `implementor` skill may commit, push, open PRs and merge them. Other agents need owner authorization before committing or pushing.

<!-- BEGIN:turborepo-agent-rules -->

# This is NOT the Turborepo you know

Turborepo configuration, task behavior, and CLI commands can vary between installed versions and may differ from your training data. Resolve the `turbo` package from this file's directory or relevant workspace; in monorepos, it may not be visible from the repository root. For example, run `node -p "require.resolve('turbo/package.json')"` from a workspace that depends on `turbo`.

Read `docs/README.md` inside that installed package first, then read the relevant pages from its `docs/` directory before changing Turborepo configuration or commands. Heed deprecation notices. These bundled docs match the installed package version and are available without network access.

This block is written and re-added by `turbo` before repository-scoped commands when an AI agent is detected. In the Turborepo source repository, its template is defined in `crates/turborepo-cli/src/cli/agent_guidance.rs`. Removing the managed block while updates are enabled means a later qualifying invocation will add it again. Set `"agentGuidance": false` in the root `turbo.json` or `turbo.jsonc` to opt out; this does not remove an existing block. Keep the block committed with your work to avoid an uncommitted change on the next agent invocation.
<!-- END:turborepo-agent-rules -->
