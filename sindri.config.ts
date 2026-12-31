import { defineSindriConfig } from "@dusk/sindri";

export default defineSindriConfig({
    project: { name: "dusk-shared-packages" },
    source: { roots: ["packages"] },
    quality: {
        oxlint: { reportUnusedDisableDirectives: "error" },
        exceptions: [
            {
                rule: "oxlint/dusk/no-manual-effect-runtime-in-tests",
                reason: "Existing Promise and worker harnesses own runtime boundaries. Move each case to it.effect where its runner supports it.",
                files: {
                    "packages/dev-stack/lifecycle.db.test.ts": 3,
                    "packages/dev-stack/services.db.test.ts": 1,
                    "packages/dev-stack/test-command.db.test.ts": 3,
                    "packages/drizzle-effect/bridge.db.test.ts": 8,
                    "packages/test-artifacts/push-transport.test.ts": 2,
                    "packages/test-artifacts/push.test.ts": 11,
                    "packages/test-browser/primitives.test.ts": 8,
                    "packages/test-browser/remotes.test.ts": 2,
                    "packages/test-db/cleanup.db.test.ts": 3,
                    "packages/test-db/contracts.test.ts": 2,
                    "packages/test-db/locks.db.test.ts": 6,
                    "packages/test-db/postgres.db.test.ts": 6,
                    "packages/test-db/reset.db.test.ts": 2,
                    "packages/test-db/scenario.db.test.ts": 5,
                    "packages/test-db/scenario.test.ts": 1,
                    "packages/test-db/sql.db.test.ts": 1,
                    "packages/test-db/test/template.ts": 1,
                    "packages/test-db/tune.test.ts": 1,
                    "packages/test-db/worker-resources.db.test.ts": 2,
                    "packages/test-property/contracts.test.ts": 3,
                    "packages/test-property/reset.db.test.ts": 1,
                    "packages/test-reporters/reporters.test.ts": 1,
                    "scripts/ci.test.mjs": 1,
                },
            },
            {
                rule: "oxlint/dusk/no-real-time-wait-in-tests",
                reason: "Transport, process and driver self-tests wait on real external resources. Replace waits with signals as those harnesses change.",
                files: {
                    "packages/drizzle-effect/bridge.db.test.ts": 1,
                    "packages/sindri/test/heavy.test.ts": 1,
                    "packages/test-artifacts/push-transport.test.ts": 2,
                    "packages/test-reporters/reporters.test.ts": 1,
                },
            },
            {
                rule: "oxlint/dusk/no-test-in-loop",
                reason: "Two restored SQL cases still register successive commits in loops.",
                files: {
                    "packages/test-db/sql.db.test.ts": 2,
                },
            },
            {
                rule: "oxlint/dusk/no-test-timeout-or-unreasoned-skip",
                reason: "Existing integration tests launch subprocesses with their own deadlines. Move the limits into runner config.",
                files: {
                    "packages/sindri/test/changed.test.ts": 4,
                    "packages/sindri/test/quality.test.ts": 1,
                    "packages/test-artifacts/push-transport.test.ts": 1,
                    "packages/test-artifacts/push.test.ts": 2,
                    "packages/test-browser/remotes.test.ts": 1,
                    "packages/test-reporters/reporters.test.ts": 6,
                },
            },
            {
                rule: "oxlint/dusk/no-wall-clock-in-tests",
                reason: "Existing integration tests measure real transport and database deadlines.",
                files: {
                    "packages/drizzle-effect/bridge.db.test.ts": 4,
                    "packages/test-artifacts/push-transport.test.ts": 2,
                    "packages/test-db/worker-resources.db.test.ts": 2,
                },
            },
            {
                rule: "oxlint/dusk/prefer-effect-fn",
                reason: "Existing generator helpers predate named spans. Lower the count when moving each helper to Effect.fn.",
                files: {
                    "packages/observability/observability.test.ts": 2,
                    "packages/observability/operation.ts": 2,
                    "packages/sindri/command.ts": 1,
                    "packages/test-artifacts/report-writer.ts": 1,
                    "packages/test-browser/remote-protocol.ts": 1,
                    "packages/test-browser/remotes.ts": 4,
                    "packages/test-browser/request.ts": 1,
                    "packages/test-browser/totp.ts": 1,
                    "packages/test-db/scenario.ts": 1,
                    "packages/test-property/fast-check.ts": 1,
                    "packages/test-property/index.ts": 1,
                    "packages/test-property/probe.ts": 1,
                    "packages/test-property/reset.db.test.ts": 1,
                    "packages/test-reporters/journey.ts": 3,
                },
            },
        ],
        commands: [
            {
                name: "typecheck",
                command: ["pnpm", "check"],
                format: "tsc",
            },
            ...(process.env.CI_STATIC_ONLY === "1"
                ? []
                : [
                      {
                          name: "ci-wiring",
                          command: [
                              "node",
                              "--test",
                              "scripts/ci.test.mjs",
                              "scripts/ci-tree.test.mjs",
                          ],
                      },
                  ]),
        ],
    },
});
