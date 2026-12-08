import MimirReporter from "@dusk/test-reporters/vitest";

export default class DspReporter extends MimirReporter {
    constructor() {
        const name = process.env.npm_package_name.replace(/^@dusk\//u, "");
        const kind =
            name === "test-reporters"
                ? "browser"
                : process.env.npm_lifecycle_event === "test:db"
                  ? "db"
                  : "unit";
        super({
            suite: `${name}-${kind}`,
            ...(kind === "browser" ? { kind } : {}),
        });
    }
}
