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

Database self-tests may create or modify only `dusk_shared_test` and databases named `dusk_shared_test_*` on localhost:5432, such as worker copies and scenario fixtures. They flush Redis databases from the `REDIS_URL` index upward; point it at a dedicated Redis. Credentials stay outside tracked files. Product owners handle changes in their repositories; shared-package work belongs here.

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
Keep the same cache directory, `DSP_HEAVY_SLOTS` and `DSP_HEAVY_REPO_SLOTS`
across callers. Set `DSP_HEAVY_SLOTS` to a positive integer to change the host cap,
or `0` for unlimited. Each repo also has a cap: `DSP_HEAVY_REPO_SLOTS`, a positive
integer that defaults to `max(1, total slots - 1)`. With three host slots, one repo
can hold two, so another repo can use the third. Repo identity is the absolute Git
common directory; linked worktrees share a cap. Outside Git, identity is the cwd.
Repo locks live under `dsp-heavy/repos/<sha256-of-repo-id>/slot-<i>`. Jobs acquire a
repo slot before a host slot and hold both for the command lifetime.
With `CI=true`, unset or empty means unlimited; an explicit positive count still
limits CI. Unlimited runs bypass both caps. Slots use Linux `flock` and Bash >=5.1.
A waiting job names the repo cap or global pool and reports that pool's holders
once, then blocks without polling. Slot files hold best-effort PID and command
info, not ownership. The wrapper alone holds the lock descriptors, forwards signals,
waits for the command and returns its exit status. The command and its descendants
never inherit the locks. Both slots free when the command exits or the wrapper dies.

## Read before you touch

| Topic                                                                  | Read first                                              |
| ---------------------------------------------------------------------- | ------------------------------------------------------- |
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

Expect `ci / gate`, `ci / db`, `ci / browser-shard (<i>)`, and `ci / browser` on PR updates and pushes to integration branches. Only `ci / browser` reports the combined browser outcome. With `unit-shards` above 1, CI also runs `ci / unit-shard (<i>)` and `ci / unit`. With `db-shards` above 1, CI runs `ci / db-shard (<i>)` and `ci / db` summarizes them. Draft PRs skip the browser plan, shards, and combined check. Gate, DB, and enabled unit shards still run. The primary caller listens for `[opened, synchronize, reopened, ready_for_review]`. Marking a PR ready starts browser checks. A separate caller handles label events. DSP calls the reusable workflow from the same commit, with `main` as its integration branch. DSP's own CI runs on GitHub-hosted ARM because the public repository gets those runners for free. Product callers use their own ephemeral Blacksmith `runner`. Full and static PR updates each cancel superseded runs in their own per-PR group.

Tool repos can set `tool-mode: true` to run a single test job. Set these inputs on the caller's `ci` job:

```yaml
with:
    runner: blacksmith-4vcpu-ubuntu-2404-arm
    postgres: true
    tool-mode: true
```

Tool mode defaults to `false`. With it enabled, `ci / gate` checks out the caller, restores the pnpm store, installs locked dependencies, runs `pnpm ci:gate` with its unit tests, then runs `pnpm ci:db`. It runs the DB stage after a gate failure if installation succeeded. Set `postgres: false` for tools that need neither service. The workflow skips all plans, shards, aggregate jobs, and browser jobs before runner allocation. The three shard counts must each be 1. The pnpm store uses the standard Actions cache, which Blacksmith routes to its colocated cache. [Blacksmith cache docs](https://docs.blacksmith.sh/blacksmith-caching/dependencies-actions.md)

Before merging, a tool-mode caller must see `ci / gate` and `ci / Mimir / submit Mimir results` pass on the PR head. The gate caches its Mimir results even if a stage fails.

- `pnpm ci:gate` has a 20-minute limit. DSP runs Sindri quality and unit self-tests outside `@dusk/test-reporters`. When `CI_UNIT_SHARDED=1`, callers run their static checks here and skip the unit stage.
- `pnpm ci:unit` receives `CI_UNIT_SHARD=<i>/<N>` and passes it to each package's Vitest run as `--shard=<i>/<N>`. A shard can contain no test files in a small package. Write reports or a result marker to `ci-reports/unit/`. The workflow adds the command outcome and caches that directory as `unit-results-<i>`. `ci / unit` summarizes the command outcomes and requires every shard job to succeed and every cache handoff to arrive.
- `pnpm ci:db` runs in parallel with the gate, with a 30-minute limit. With `db-shards: 1`, `ci / db` runs the full suite. Above 1, pass `CI_DB_SHARD=<i>/<N>` to each DB package's Vitest run as `--shard=<i>/<N>`. Each shard prepares and migrates its template on its own disposable Postgres service and gets its own Redis when `postgres: true`.
- DB shard callers write their stage summary to `ci-reports/db/shard-<i>.md`, including a skip reason when tests do not run. The workflow adds `dsp-ci-db-result-<i>.txt` with the command outcome and caches the entire directory as `db-results-<i>`. `ci / db` requires every shard and cache handoff and includes each available stage summary even after failures.
- `pnpm ci:browser` receives `CI_BROWSER_SHARD=<i>/<N>` and writes its report to `ci-reports/browser-blob/`. Each shard caches that directory as `browser-blob-<i>` even when tests fail. DSP shards the `@dusk/test-reporters` Vitest self-tests, which run Playwright fixtures in Chromium and use Playwright's ffmpeg to record clips.
- `pnpm ci:browser:merge` receives every shard cache's files in `ci-reports/browser-blob/` and writes the browser job summary. Use distinct report filenames across shards because the workflow downloads them into one directory. `ci / browser` requires every report cache, a successful result from every shard, and a successful merge. The merge script still runs after a failed shard or missing cache handoff and can summarize the reports that arrived.

Package changes select the changed packages and their dependents. Workspace changes run every check across the workspace. Every shard must write at least one report file, even on a Markdown-only skip. Write a result marker with the skip reason when there are no reports. An empty or missing report directory fails the shard. DSP skips dependency installation and tests for Markdown-only changes and writes result markers for the enabled shards.

Pass an optional caller plan through the string inputs `db-selection` and `browser-selection`. The exact plan value `empty` skips the matching matrix before runners start. The corresponding `ci / db` or `ci / browser` check reports the empty plan and passes. A nonempty plan still requires every shard and cache handoff. Use the same selection code the test scripts use. The caller should pass the plan output only after it verifies that the planner succeeded. An absent, unreadable or unrecognized output runs the full matrix. Schedules and opted-in pushes that cannot reuse PR tree proof run the full plan, even when the caller supplied `empty`. Tool mode keeps its combined gate.

```yaml
ci:
    needs: selection
    if: ${{ !cancelled() }}
    # Keep the existing uses, permissions and other inputs.
    with:
        db-selection: ${{ needs.selection.result == 'success' && needs.selection.outputs.db || '' }}
        browser-selection: ${{ needs.selection.result == 'success' && needs.selection.outputs.browser || '' }}
```

DSP's gate writes Sindri JSON to `ci-reports/sindri.json` alongside the human log. Each selected workspace unit or DB suite writes a Mimir report under `.reports/`. The browser shard reports the outer `test-reporters-browser` self-test suite. Its nested Playwright fixture reports stay local. A failed gate check still runs the selected unit suites.

Grant `actions: read`, `contents: read`, `pull-requests: read`, and `id-token: write` on the caller job that invokes reusable CI. Gate and browser use PR metadata to confirm the static lane. Default test jobs receive read permissions. Only the Mimir submission job and explicitly enabled Turbo cache test jobs have `id-token: write`. The workflow chooses the cache job before it starts and sets the cache mode in that job. Producing jobs cache `mimir.json`, `ci-reports/sindri.json`, and `.reports/` when present, including after a failed test command.

`ci / Mimir / submit Mimir results` runs in `.github/workflows/submit-mimir.yml` on the caller's runner and checks out that workflow's DSP commit. DSP runs this job on pushes to `main` and its nightly schedule. DSP skips it on its own PRs because the local call follows the PR commit. Fork PRs skip submission. Callers can pass `submit-mimir-results: false` on branches where they want to skip delivery. The optional `mimir-url` input accepts `https://mimir.emetaline.com`.

CI credentials come from Infisical through OIDC identities that Dusk administers.

The submitter reads the repository and run ID from the GitHub context. The Actions API supplies producer job IDs, run attempts, and runner names. The cache key includes the run ID, producer's attempt and `job.check_run_id`. The submitter selects producers from the current attempt. On a partial rerun, copied jobs keep their original archive, ID and attempt. Mimir joins results to the job that produced them.

Producer job lookups retry HTTP 429 and 5xx after 2, 5 and 10 seconds. The cache action handles cache transfer retries. The push client retries only the failed Mimir request or storage PUT on HTTP 429, HTTP 5xx or network reachability failures, twice after one and two seconds. Mimir operations have a 30-second deadline and storage PUTs have a 60-second deadline, including response-body reads. At most four attachment PUT → stored pairs run concurrently. Attachment retries do not restart the report POST. The submission job fails if source validation fails, an expected cache handoff is unreadable or missing, or any report, Sindri result or attachment remains unsubmitted after retries. Logs name the failed stage and pending attachment count. Timeouts fail submission. Logs show report and Sindri acceptance for each archive. Rerun the submission job in Actions to submit retained archives again. Replays use the producing jobs' original attempts and Sindri submission IDs. Cache handoffs remain available until backend eviction.

### Cache handoffs

CI files live in the runner's Actions cache. On Blacksmith, the pinned
`actions/cache/save` and `actions/cache/restore` v5 actions use Blacksmith's
colocated backend instead of GitHub. Blacksmith documents 25 GB of free storage
per repository per week, no extra cache charge, and least-recently-used eviction
for entries last accessed more than seven days ago. DSP's hosted ARM jobs use
GitHub's cache. Neither backend creates Actions artifacts.
[Blacksmith cache docs](https://docs.blacksmith.sh/blacksmith-caching/dependencies-actions.md)

Keys have the form `dsp-handoff-<run-id>-<producer-attempt>-<producer>`.
Producer identities are `browser-build-<job-id>`, `browser-blob-<shard>-<job-id>`,
`unit-results-<shard>-<job-id>`, `db-results-<shard>-<job-id>` and `mimir-<job-id>`.
The browser plan reports its producing attempt, so rerun shards read that build.
Fan-in jobs resolve copied producers through the jobs API, including their
original execution, attempt and runner. Every required restore uses
`fail-on-cache-miss: true`. Eviction fails the consumer; rerun the whole workflow
to produce fresh handoffs. Cache entries have no one-day retention setting.

Mimir restores producer data before fetching its Infisical key. A restricted tar
extractor writes only ordinary files and directories below a fresh temporary
root. Absolute paths, traversal, links and special files fail restoration.

Remove the sibling `cleanup` job when bumping DSP. There are no Actions artifacts
to delete. Callers on older SHA pins retain their pinned cleanup workflow.

### Shared browser build

Set `browser-build-command` to build once for all browser shards in the `browser plan` job. It uses the caller's runner, computes the shard matrix, checks out the caller and runs `pnpm install --frozen-lockfile` before executing the command with Bash. Drafts, the static lane, tree-proof reuse, tool mode and an honored empty selection skip the job. Omit the command to keep the existing browser plan and shard jobs.

```yaml
with:
    browser-shards: 4
    browser-build-command: pnpm --filter app --filter admin build
    browser-build-paths: |
        apps/app/build/
        apps/admin/build/
```

List one literal repository-relative file or directory per line. Include only build outputs that can be shared through the Actions cache. Symlinks must use relative targets included in the archive. For a path under a symlink, list the link and its target. The job caches the outputs in one archive per producing attempt with a manifest that records the paths, checkout commit, run ID and attempt. Shards unpack the archive before `pnpm ci:browser` and export its absolute root as `DSP_BROWSER_BUILD_DIR`. Paths inside the archive match the caller checkout. If app loads dependencies from the workspace, the caller can copy `"$DSP_BROWSER_BUILD_DIR/apps/app/build"` to `apps/app/build` before starting app.

A failed or skipped required build, a missing cache handoff, or a manifest that disagrees with the shard checkout or producing run attempt fails the shards and `ci / browser`. The caller's browser command should use the shared outputs whenever `DSP_BROWSER_BUILD_DIR` is set. The build job supplies no test evidence. Browser shards still report their test results and supply any tree-proof evidence.

The caller could cache its build task in Turbo if the build inputs and outputs are covered by the task hash and output globs. Parallel shards can all miss the same cold cache, so the shared job runs the command once even on a miss. `turbo-remote-cache` supplies credentials only to the existing test jobs. The shared build job gets no Turbo cache credentials. Callers can cache Playwright browser downloads with `actions/cache` if needed.

### Caller migration

Existing DSP pins keep working until a caller re-pins. When updating the reusable workflow and submodule pin together:

- Remove the sibling `cleanup` job; DSP no longer creates handoff artifacts.
- Replace the required tool-mode check `ci / submit Mimir results` with `ci / Mimir / submit Mimir results`.
- Grant `pull-requests: read` on the caller's `ci` job so reusable CI can confirm live PR labels.
- Adopt the primary caller and separate `ci-label.yml` workflow below. Move label triggers out of the primary CI workflow, read the live lane on each PR run, and use the separate static and full concurrency groups in the example.

### Turbo remote cache

`turbo-remote-cache` defaults to `false`. Use `turbo-cache-identity-id` to select a different cache identity. Same-repository PRs and pushes read and write the cache. Fork PRs and `risk:low` runs use jobs without cache credentials or OIDC. The nightly schedule runs every selected task with `local:,remote:w` to refresh the cache without reading it.

Configure `remoteCache.signature: true` in the cache-enabled Turbo config. The HMAC-SHA256 signature detects changed or unsigned cache data. Same-repository PR authors can write and sign results, so enable the cache only in repositories that trust those authors to produce test results.

Before opting in, audit each cacheable `test:unit`, `test:db`, and `test:browser` task through its CI command.

- Hash the test code, migrations, schema, seeds, fixtures, and shared test-support source. Include root config and scripts the task reads. Verify a change to each input alters the consuming test hash.
- Hash all test-relevant runtime settings and actual tool versions. Hash the DB and Redis URL shapes and service versions, along with settings such as `NODE_ENV` and `TEST_DB_LANE`. Use `passThroughEnv` only for values whose behavior is already represented by a hashed input, such as disposable DB credentials. Include `DSP_CI_TEST_RUNTIME` for the runner OS, architecture, Node and Bun versions, and service image IDs. Include the locked Playwright/browser revision and settings that override it.
- Pass each shard index and count to Turbo after `--` as part of the task arguments, or hash the equivalent shard variables. Verify different shards have different hashes.
- Keep `.reports/` outside every Turbo output glob, including root-relative globs. Leave only portable outputs in the cache. If a browser aggregate needs blob reports, preserve its required files or generate a fresh shard marker on replay. Keep credentials and run-specific data out of output files and task logs.
- With `DSP_TURBO_CACHE` set, invoke `node <DSP_SUBMODULE>/scripts/ci-turbo.mjs test:<kind> [Turbo arguments]` for eligible tasks. The caller root must resolve `@dusk/test-artifacts`, `@effect/platform-node`, and `effect`. The command runs Turbo with the selected cache mode and writes a fresh, zero-case passed Mimir report for each replay with the task ID, hash, and cache source. The tool uses `mimir.json` in the caller root. Keep the existing uncached command when the environment variable is absent. If the caller installs dependencies or runs other commands in the same step, remove the cache credentials from those child environments. Give them only to the Turbo command.
- Confirm a repeat run hits, an input change misses, and the nightly re-executes all tests. Leave tasks that depend on live or unrepresented state uncached.

Sindri runs `node --test scripts/ci.test.mjs scripts/ci-tree.test.mjs` in the gate to check submissions, stage outcomes, and PR tree proof. Run it directly with Node and Python 3 to check the CI wiring. [Mimir issue #9](https://github.com/Dusk-Studio/mimir/issues/9) tracks acceptance.

With `main-tree-skip: true`, a ready PR outside tool mode can record a tree-proof receipt in its mark job log. Reuse lasts seven days from the producing job's completion; no marker file is stored. Gate, DB, unit tests and every browser shard must pass and supply positive evidence that their suites ran. When `CI_TREE_PROOF_REQUESTED=1`, each caller test command appends `dsp-tree-tested=true` to `GITHUB_OUTPUT` only after its selected suites run and pass. With units inside gate, gate supplies that evidence for both checks and unit tests. The workflow copies evidence from each shard's own archive and checks every planned shard. Missing or unreadable evidence, an explicitly empty plan, Markdown-only skips, cache-only results, drafts, static runs and failed stages leave the marker unset. DSP uses fresh passing Sindri and Mimir reports as its evidence and excludes suites with any cache replay.

The workflow captures each test job's checked-out commit and attaches it to its passing evidence. All required stages and shards must report the same PR merge commit. If any checkout differs or the evidence is unreadable, CI logs a notice and skips the marker. CI reads the tested commit's tree and first parent from the Git API, so a base update before all checkouts still allows a proof for the base the jobs tested. The marker records the proving run, attempt and job and a hash of the reusable workflow inputs. The hash excludes `db-shards`, `browser-shards` and `unit-shards` and includes every other input in key order. An invalid shard count prevents proof reuse and leaves validation to the shard planner. The mark job logs one `DSP_CI_TREE_PROOF` receipt bound to its run, attempt and job. Job logs do not count toward GitHub Actions artifact storage. [GitHub Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions) Tool mode skips both tree-proof jobs.

`main-tree-skip` defaults to `false`. An opted-in push can reuse a proof when the push tree and workflow inputs match the marker and the push's previous commit is the same first parent recorded by the PR. Keep the same suite selection rules on PR and push. The marker can't see a caller's selection, so a push that would run more than its PR, such as a full push after a scoped PR, still matches and skips. The full suite then runs only in the nightly. Callers with reduced PR plans must run the full suite on PRs whose changes cannot be scoped, such as lockfile and gitlink changes, because the push reuses the PR proof as-is. The lookup resolves the pushed commit through `commits/<sha>/pulls`, requires its merged PR in the same repository, then lists successful PR runs for that PR head and caller workflow path. The Actions API must show a completed, successful `pull_request` with a same-repository head. The run must reference the same pinned DSP reusable workflow SHA as the push. The lookup requires one successful mark job with successful record and provenance steps, reads its single log receipt, verifies the receipt's run, attempt and job, then reads the recorded merge commit from the Git API. Its tree and first parent must match the receipt and push. Its second parent must match the PR head recorded by Actions. A rejected or missing proof requires the full suite. This includes a bundled multi-merge push with a different first parent, a forced push, an unreadable proof, and a changed workflow pin. The workflow sets `CI_TREE_PROOF=rejected` in the test jobs that run after an opted-in push falls back. Caller scripts must bypass affected selection when that value is set.

The `reuse PR CI results` job looks up the proof and, on a hit, links the proving run in its summary and uploads a passed Mimir report with zero cases from the same runner. The report uses the caller's root `mimir.json` project and records the tree and proving run URL in its note. Gate, DB, unit, and browser jobs skip after the pointer cache save and lookup succeed. A pointer job failure fails the workflow and leaves the test jobs eligible to run.

A PR with the `risk:low` label runs static checks in `ci / gate`. Callers' `pnpm ci:gate` must honor `CI_STATIC_ONLY=1` and run typecheck, lint, formatting, and Sindri quality without unit or DB tests. DSP also omits its Node CI wiring tests in this lane. DB and unit jobs and browser shards and plans skip. Outside tool mode, `ci / browser` passes with a summary that lists the skipped suites. Tool mode runs its static gate and keeps its usual required checks.

Use [`.github/workflows/ci-label.yml`](.github/workflows/ci-label.yml) alongside the primary `ci.yml`. Set `runs-on` in the label job and the primary workflow's lane job to the same label the primary workflow passes as `runner`. Only the separate workflow listens for `labeled` and `unlabeled`. Its same-repository `risk:low` job uses `actions: write` to reconcile the latest CI run for the current PR head with the live label. If the run is active in the static lane and the label is gone, it cancels that attempt. It waits for the attempt to finish before rerunning CI in the live lane. Unrelated labels stay in the separate workflow's check suite and leave the primary CI checks in place. Fork PRs use the full lane.

Every whole PR run reads the live labels before choosing `pr-ci-lane`, including reruns with an old event payload. Static and full PR updates have separate concurrency groups. Reruns have a run-specific group and leave current runs alone. Gate and browser recheck the label and head before passing the static lane. The separate `static-cancel` job watches the current attempt and cancels it if the label is removed. It holds `actions: write` and runs without a checkout. The `pr-ci-cancel-static` input makes gate and browser wait for that cancellation if they see removal first. Set it alongside the cancellation job and keep `ci` as the test job ID so the watcher can find `ci / gate` and `ci / browser`. Static test failures still fail CI. Pushes and schedules pass `full` as the lane. Rerun the whole workflow after a label change so the lane selector runs again.

Keep the primary workflow named `ci.yml` or update the label workflow's Actions API lookup. Use the trigger, lane read, concurrency and caller permissions together. Set `main-tree-skip: true` and add the nightly `schedule:` trigger in the same commit when opting in.

```yaml
name: CI

on:
    pull_request:
        types: [opened, synchronize, reopened, ready_for_review]
    schedule:
        - cron: "37 2 * * *"
    push:
        branches: [main]

permissions:
    contents: read

jobs:
    lane:
        name: Read PR lane
        if: github.event_name == 'pull_request'
        permissions:
            pull-requests: read
        runs-on: blacksmith-4vcpu-ubuntu-2404-arm
        timeout-minutes: 2
        outputs:
            lane: ${{ steps.select.outputs.lane }}
        steps:
            - name: Read live PR labels
              id: select
              shell: bash
              env:
                  GH_TOKEN: ${{ github.token }}
                  PR_NUMBER: ${{ github.event.pull_request.number }}
                  EXPECTED_HEAD: ${{ github.event.pull_request.head.sha }}
              run: |
                  pr=$(curl --fail --silent --show-error --retry 2 --max-time 10 \
                      --header "Authorization: Bearer $GH_TOKEN" \
                      --header "Accept: application/vnd.github+json" \
                      "$GITHUB_API_URL/repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER")
                  lane=$(jq -er --arg head "$EXPECTED_HEAD" --arg repo "$GITHUB_REPOSITORY" '
                      select(.state == "open" and .head.sha == $head and (.labels | type == "array")) |
                      if .head.repo.full_name == $repo and any(.labels[]; .name == "risk:low")
                      then "static" else "full" end
                  ' <<< "$pr")
                  echo "lane=$lane" >> "$GITHUB_OUTPUT"
            - name: Select static lane
              if: steps.select.outputs.lane == 'static'
              run: echo "Live label selection calls for static checks."
            - name: Select full lane
              if: steps.select.outputs.lane == 'full'
              run: echo "Live label selection calls for full CI."

    static-cancel:
        needs: lane
        if: needs.lane.outputs.lane == 'static'
        permissions:
            actions: write
            pull-requests: read
        uses: Dusk-Studio/dsp/.github/workflows/cancel-static-ci.yml@<DSP_SHA>
        with:
            runner: blacksmith-4vcpu-ubuntu-2404-arm

    ci:
        needs: lane
        if: ${{ !cancelled() && (github.event_name != 'pull_request' || needs.lane.result == 'success') }}
        concurrency:
            group: ci-${{ github.event_name == 'pull_request' && github.run_attempt == 1 && format('pr-{0}{1}', github.event.pull_request.number, needs.lane.outputs.lane == 'static' && '-static' || '') || format('run-{0}', github.run_id) }}
            cancel-in-progress: ${{ github.event_name == 'pull_request' && github.run_attempt == 1 }}
        permissions:
            actions: read
            contents: read
            id-token: write
            pull-requests: read
        uses: Dusk-Studio/dsp/.github/workflows/reusable-ci.yml@<DSP_SHA>
        with:
            runner: blacksmith-4vcpu-ubuntu-2404-arm
            main-tree-skip: true
            pr-ci-lane: ${{ needs.lane.outputs.lane || 'full' }}
            pr-ci-cancel-static: true
            postgres: true
            browser-shards: 1
            unit-shards: 1
            db-shards: 1
            mimir-url: ${{ vars.MIMIR_URL }}
```

Callers supply `runner` and `postgres`. Use the caller's Blacksmith label for `runner`. It must give each job a fresh, ephemeral VM. The OIDC submit job runs on the same label after caller code, so a persistent self-hosted runner would let caller code leave state behind for it. If `postgres-image` is omitted or empty, it defaults to `postgres:18`, which matches production. Use it to select a Postgres image with extensions the caller needs. `browser-shards`, `unit-shards`, and `db-shards` default to 1 and accept integers from 1 to 256, the GitHub matrix limit. DSP uses 1 for all three. `db-timeout-minutes` sets the timeout for each DB shard job, the `db` job, or the combined tool-mode `gate` job, defaulting to 30. With `postgres: true`, gate, DB, unit shards, and browser shards each get their own loopback Postgres and Redis 7 through `TEST_DATABASE_URL` and `REDIS_URL`. Caller scripts select packages and run tests. Outside tool mode, they also install locked dependencies. Product callers pin `.github/workflows/reusable-ci.yml` and the DSP submodule to the same DSP commit in one change.

Use Conventional Commits: `type(scope): imperative summary`, under 72 characters. For meaningful changes, add a blank line and bullets stating what changed and why. Commit messages contain the subject and, when needed, the change bullets. An implementer working under the `implementor` skill may commit, push, open PRs and merge them. Other agents need owner authorization before committing or pushing.

<!-- BEGIN:turborepo-agent-rules -->

# This is NOT the Turborepo you know

Turborepo configuration, task behavior, and CLI commands can vary between installed versions and may differ from your training data. Resolve the `turbo` package from this file's directory or relevant workspace; in monorepos, it may not be visible from the repository root. For example, run `node -p "require.resolve('turbo/package.json')"` from a workspace that depends on `turbo`.

Read `docs/README.md` inside that installed package first, then read the relevant pages from its `docs/` directory before changing Turborepo configuration or commands. Heed deprecation notices. These bundled docs match the installed package version and are available without network access.

This block is written and re-added by `turbo` before repository-scoped commands when an AI agent is detected. In the Turborepo source repository, its template is defined in `crates/turborepo-cli/src/cli/agent_guidance.rs`. Removing the managed block while updates are enabled means a later qualifying invocation will add it again. Set `"agentGuidance": false` in the root `turbo.json` or `turbo.jsonc` to opt out; this does not remove an existing block. Keep the block committed with your work to avoid an uncommitted change on the next agent invocation.
<!-- END:turborepo-agent-rules -->
