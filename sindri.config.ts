import { defineSindriConfig } from "@dusk/sindri";

export default defineSindriConfig({
    project: { name: "dusk-shared-packages" },
    source: { roots: ["packages"] },
    quality: {
        commands: [
            {
                name: "typecheck",
                command: process.env.TURBO_SCM_BASE
                    ? ["pnpm", "check", "--affected"]
                    : ["pnpm", "check"],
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
