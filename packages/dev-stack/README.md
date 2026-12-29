# Dev stacks

`@dusk/dev-stack` runs isolated local product lanes. Add it as a `workspace:*` development dependency and add `.dev-stack/` to the product's `.gitignore`.

Install Node 26, pnpm 12.4.2, Heimdall, PostgreSQL (`initdb`, `pg_ctl`) and Valkey (`valkey-server`). Linux `flock` holds the worktree and service startup locks. No Docker or privileged service setup is needed.

## Product config

Export a `DevStackConfig` from `dev.config.ts`. The product owns its process commands, migrations, seeds, environment mapping and auth flow. Keep the seed and login code in one hook module. No application route or environment-dependent auth behavior is needed.

```ts
import type { DevStackConfig } from "@dusk/dev-stack";
import { run } from "@dusk/dev-stack";
import { seed, login } from "./scripts/dev-login.ts";

export default {
    project: "example",
    templateSources: ["packages/db/migrations", "scripts/seed.ts"],
    ports: ["viewer", "api"],
    env: (lane) => ({
        PORT: String(lane.ports.api),
        PUBLIC_URL: lane.urls.viewer ?? "",
        BETTER_AUTH_URL: lane.urls.viewer ?? "",
    }),
    processes: (lane) => [
        {
            command: ["pnpm", "exec", "api", "--port", String(lane.ports.api)],
            ready: `${lane.urls.api}/ready`,
        },
        {
            command: [
                "pnpm",
                "exec",
                "vite",
                "--host",
                "127.0.0.1",
                "--strictPort",
                "--port",
                String(lane.ports.viewer),
            ],
            ready: `${lane.urls.viewer}/ready`,
        },
    ],
    prepare: async (databaseUrl) => {
        await run(["pnpm", "db:migrate"], { DATABASE_URL: databaseUrl });
        await run(["pnpm", "db:seed"], { DATABASE_URL: databaseUrl });
    },
    seed,
    login,
} satisfies DevStackConfig;
```

List every file that shapes the migrated, seeded template in `templateSources`, including migration and seed code. Contents determine the template cache key. Preparation runs under the test-db template advisory lock. Each lane clones that template through test-db's clone code. Keep the template free of lane credentials: `seed(lane)` creates its generated owner after the app becomes ready. `lane.credential` has a generated email, a random password and a string record for enrollment data such as a TOTP key. The hook may update that record; the supervisor persists it after successful seeding.

`DATABASE_URL` and `REDIS_URL` always override both Heim's values and `env(lane)`. All product processes inherit `heim env run <project>/dev`, then the lane overrides. Pass allocated ports explicitly to dev servers and use strict port binding. Run commands directly, or declare every required key in Turbo's strict environment lists. Disable external writers such as email and GitHub recovery through the product's config when the lane should stay local.

`prepare` inherits the same Heim environment. Use the supplied database URL explicitly for every migration and seed command. `login` runs outside Heim and must use the lane's own URLs and saved credential. It should complete the ordinary password and two-factor sign-in and write Playwright storage state to `<lane.directory>/browser.json` through `writePrivateJson`. Never log the credential, auth response or cookie jar. Agents can use that file through their browser's storage-state support.

## Commands for product AGENTS.md

Wire these package scripts:

```json
{
    "dev:up": "dsp-dev up",
    "dev:down": "dsp-dev down",
    "dev:ls": "dsp-dev ls",
    "dev:login": "dsp-dev login"
}
```

- `pnpm dev:up` starts this worktree's lane and prints its URLs and startup time. Repeating it reuses a ready lane. It waits for every process readiness URL and the seed hook before returning.
- `pnpm dev:login` completes real sign-in and prints only the path to `.dev-stack/browser.json`. Load it as Playwright storage state. Credentials and two-factor state stay in `.dev-stack/state.json`; both files use mode 600 inside a mode-700 directory.
- `pnpm dev:ls` lists live lanes across products and worktrees, with their project, worktree path and status.
- `pnpm dev:down` stops this worktree's process groups, flushes its Redis database, drops its Postgres clone and releases its slot. It removes saved auth state. The last lane to go down stops the shared systemd units. Cached templates stay on disk.

The worktree's canonical absolute path determines its stable lane ID. A supervisor holds a Postgres advisory slot lock for the whole run. It claims the first free slot from a stable starting point, probes its ports, and keeps its Redis database separate. The managed Valkey server has 256 databases; up to 32 simultaneous lanes have 16 ports each in the range 20000–21007. At least six free Redis databases are required. Slots are retained until cleanup finishes. An occupied port makes allocation try another slot; a server must fail startup rather than select its own fallback port.

With a user systemd manager, Postgres and Valkey run as transient `dsp-dev-postgres.service` and `dsp-dev-valkey.service` units outside the launching shell's scope. A custom cache directory adds a stable suffix to both names. `pnpm exec dsp-dev stop-services` stops idle Postgres and Valkey servers, including daemons started without systemd. Both commands leave the servers running while a worktree holds a lane lock, including during startup and cleanup. The next `dev:up` restarts stopped services. Existing healthy daemons move into units only on their next start. Without a user systemd manager, both servers daemonize directly and stay up across lane shutdowns until you run `stop-services`.

Managed Postgres starts with `fsync=off`, `synchronous_commit=off` and `full_page_writes=off`. Its private data directory is disposable; do not store durable data on this server. No tmpfs mount is attempted because the directory shares the host user's cache. Existing managed servers retain their startup configuration until restarted.

The shared servers, service credentials and supervisor registry live under `${XDG_CACHE_HOME:-~/.cache}/dsp-dev`, private to the OS user. Use the same cache directory in every worktree. Servers bind only loopback, use generated passwords and need no Infisical credential. `.dev-stack/supervisor.log` contains private subprocess output; do not attach it or print it without removing secrets. Normal command output contains no credentials.

A stopped process makes the supervisor tear down the whole lane. Normal signals use the same cleanup. Each process group has an IPC guardian that kills the group if its supervisor dies. A supervisor killed with SIGKILL cannot run database finalizers; the next `dev:up` replaces its named dev database and clears its Redis slot before use. `dev:down` needs a live supervisor. No deployed service is inspected or changed.

`services` is a test seam for a dedicated loopback Postgres and Redis pair. `databasePrefix` must produce explicit `*_dev_*` database names. The seam inherits the test runner environment instead of invoking Heim again, so CI needs no Infisical access. DSP's interface test uses only `dusk_shared_test_dev_*` on `localhost:5432` or `127.0.0.1:5432`. Product configs omit it and use the managed servers.

## Local test commands

Run each concurrent DB or browser job under its own `dsp-dev test`. Install Linux `setpriv` (util-linux) and `valkey-server`. No `dev.config.ts` or running dev stack is needed.

```sh
heim env run example/dev -- pnpm exec dsp-heavy pnpm exec dsp-dev test pnpm test:db
```

The command inherits the caller's environment, including the Postgres template in `TEST_DATABASE_URL`. Each invocation overrides `TEST_DB_LANE` with eight random hex digits and sets `REDIS_URL` and `TEST_REDIS_URL` to database 1 on a private, password-protected loopback Valkey server. Keep Heim outside the wrapper so it cannot overwrite those values. Pass all four variables through any strict task environment.

Test workers can flush any Redis database from the starting index upward. Different starting indexes on a shared server can overlap. Each invocation gets its own 256 databases with persistence disabled. The wrapper stops Valkey when the command exits or the wrapper receives SIGINT, SIGTERM or SIGHUP. The command's exit code reaches the caller.
