# Dusk shared packages

Shared database, quality and test packages for Dusk's products. Packages ship TypeScript source through workspace resolution.

| Package                                                     | Use it for                                                                                                   |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| [`@dusk/dev-stack`](packages/dev-stack/README.md)           | Isolated local worktree processes, ports, seeded database clones and generated sign-in state                 |
| [`@dusk/drizzle-effect`](packages/drizzle-effect/README.md) | Drizzle and raw SQL on the same Effect PostgreSQL transaction                                                |
| [`@dusk/sindri`](packages/sindri/README.md)                 | `sindri quality`: the product's own oxfmt, oxlint and Knip, import-graph checks and product commands         |
| [`@dusk/test-artifacts`](packages/test-artifacts/README.md) | The `mimir.json` schema and the `.reports/` folder contract                                                  |
| [`@dusk/test-reporters`](packages/test-reporters/README.md) | Vitest and Playwright reporters, and journeys with actors and steps                                          |
| [`@dusk/test-db`](packages/test-db/README.md)               | Worker copies, scenario templates, Redis claims, resets, Vitest presets                                      |
| [`@dusk/test-effect`](packages/test-effect/README.md)       | Deterministic time and IDs, leaf replay, gates and span assertions                                           |
| [`@dusk/test-property`](packages/test-property/README.md)   | Property checks with replay commands, and boundary probes                                                    |
| [`@dusk/test-browser`](packages/test-browser/README.md)     | Real-app scenario proofs, request and session helpers, local S3 and HTTP fakes, SvelteKit guards and remotes |

Products own their Playwright config, browser setup, lint rules, Knip config and TypeScript config. These packages supply the gate that runs them and the primitives a test composes.

See the [shared agent docs](docs/agent/README.md) for stack rules and review checks.

## Mount in a product

Products can consume DSP with **pnpm** (default) or **Bun 1.5**.

### pnpm consumer

Use Node >=26, Bun 1.3.14 or newer, and pnpm 12.4.2.

1. Add this repository as a Git submodule at `packages/dusk-shared`.
2. Add its packages to the product's `pnpm-workspace.yaml`:

    ```yaml
    packages:
        - packages/dusk-shared/packages/*
    ```

3. Copy the catalog entries the packages use from this repository's `pnpm-workspace.yaml` into the product's catalog. The packages declare `catalog:` dependencies, so a missing entry fails the install.
4. Add the packages each README names as `workspace:*` development dependencies, then run `pnpm install` from the product root.

Run pnpm from the product root, never inside the mounted submodule. An install inside the submodule creates a second copy of shared dependencies such as Playwright and Effect.

### Bun 1.5 consumer

Bun callers need `bun.lock` and no `pnpm-lock.yaml`, `pnpm`, or `engines.node` requirement.

1. Add this repository as a Git submodule at `packages/dusk-shared`.
2. Pin Bun in the product's root `package.json` (for example `"packageManager": "bun@1.5.0"`), include `"packages/dusk-shared/packages/*"` in `workspaces`, and declare the required `catalog` entries in `workspaces.catalog`.
3. Add the packages each README names as `workspace:*` development dependencies and run `bun install` from the product root.
4. Expose the standard root CI scripts (`ci:gate`, `ci:unit`, `ci:db`, `ci:browser`, `ci:browser:merge`, plus `quality`, `lint`, and `test:unit` when using `dsp-changed`).
5. Call `.github/workflows/reusable-ci.yml` with `package-manager: bun` and `bun-version: '1.5.0'` (pinning both the workflow call and submodule to the same DSP commit):

    ```yaml
    jobs:
        ci:
            permissions:
                actions: read
                contents: read
                id-token: write
                pull-requests: read
            uses: Dusk-Studio/dsp/.github/workflows/reusable-ci.yml@<dsp-sha>
            with:
                runner: blacksmith-4vcpu-ubuntu-2404-arm
                postgres: true
                package-manager: bun
                bun-version: "1.5.0"
                # Required only when caller runs Node-only specialist tools such as
                # Vitest 5.x `dbPreset` (`pool: "forks"`) or Playwright:
                node-version: "26"
    ```

In `bun` mode, `reusable-ci.yml` skips `setup-pnpm`, `setup-node` (unless `node-version` is set), and pnpm store checks; caches `~/.bun/install/cache` keyed on `bun.lock`; runs `bun install --frozen-lockfile` in `tool-mode` and `plan`; dispatches `bun run ci:<stage>`; validates browser build symlinks with `bun`; and resolves the Playwright cache key from `bun.lock`.

**Limits:** Vitest 5.1.1's `forks` pool fails under Bun (`child.channel?.unref is not a function`). `@dusk/test-db`'s `dbPreset` stays on `pool: "forks"` to preserve per-worker process and environment isolation, so Bun callers running `dbPreset` (or Playwright) should pass `node-version` (for example `node-version: '26'`) instead of relying on an incidental runner Node install. `setup-node` runs with `package-manager-cache: false` and never pulls in pnpm.

Shared changes land here first. Products then bump their submodule pin and update to the new API in the same change.

## Adopt the quality and scenario tooling

1. Follow [Sindri’s Effect setup](packages/sindri/README.md#effect-diagnostics) for the shared compiler, editor, Oxlint and Knip settings. Pinning DSP alone leaves product lint and compiler choices in place.
2. Keep the [Vitest defaults](packages/test-db/README.md#vitest-wiring) when merging configs. Use [leaf replay](packages/test-effect/README.md#replay-an-external-service) for external I/O and [scenario proofs](packages/test-browser/README.md#prove-a-scenario) to reproduce an app regression against two commits.
3. Follow the [CI adoption steps](AGENTS.md#ci-checks) to move PR text and Mimir delivery to separate workflows and require the aggregate code check.

## Commands

Run these from this repository's root:

| Command                                          | What it does                               |
| ------------------------------------------------ | ------------------------------------------ |
| `pnpm install`                                   | Install the workspace                      |
| `pnpm check`                                     | Typecheck all packages with Effect tsrs    |
| `pnpm fmt` / `pnpm fmt:check`                    | Format, or check formatting                |
| `pnpm quality`                                   | Run `sindri quality` on this repository    |
| `heim env run dusk-shared/dev -- pnpm test:unit` | Unit self-tests                            |
| `heim env run dusk-shared/dev -- pnpm test:db`   | Database self-tests, one package at a time |
| `heim env run dusk-shared/dev -- pnpm test`      | Both suites                                |

The reporter self-tests in `pnpm test:unit` launch Playwright, so they need Chromium and Playwright's ffmpeg in the browser cache.

## Test environment

Run the local test commands from the repository root with Heimdall. `heim env run dusk-shared/dev -- pnpm test:db` injects the Infisical dev values. [`.env.example`](.env.example) lists the keys. GitHub Actions uses its own Postgres and Redis services.

- `NODE_ENV=test`.
- `TEST_DATABASE_URL`: a loopback Postgres URL naming `dusk_shared_test` on port 5432. Its role owns the template, can create and drop databases, and can terminate sessions on the template. The self-tests create, modify and drop only `dusk_shared_test` and databases named `dusk_shared_test_*`: worker copies, scenario fixtures and their scenario templates.
- `REDIS_URL`: a plaintext `redis://` loopback URL with a database index above zero. The self-tests flush Redis databases from that index upward, so point it at a dedicated Redis instance. Without it, the Redis claim test fails with a message asking for it.
- `TEST_DB_LANE`: optional. Set a distinct value for each concurrent run that shares the template.

Keep credentials out of tracked files.

## Reusable CI browser plans

Set `browser-plan-command` to a Bash command that discovers cases and writes the shard lists under `DSP_BROWSER_PLAN_DIR`. `CI_BROWSER_SHARD_COUNT` gives the number of shards. The plan job installs dependencies and caches that directory for this run and attempt. Each shard restores it, verifies the checkout commit and receives its absolute path in `DSP_BROWSER_PLAN_DIR`. The caller defines the list format, selects its own list using `CI_BROWSER_SHARD`, and starts the apps those cases require. A missing cache or mismatched checkout fails the shard.

Disposable CI Postgres uses a tmpfs data directory and disables `fsync`, `synchronous_commit` and `full_page_writes`. These settings are for test services only.
