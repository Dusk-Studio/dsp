export type Side = "pass" | "assertion" | "unavailable";
export type Verdict =
    | "proven"
    | "passes on base"
    | "cannot load on base"
    | "failed on head";

export function classify(base: Side, head: Side): Verdict {
    if (head !== "pass") return "failed on head";
    if (base === "unavailable") return "cannot load on base";
    if (base === "pass") return "passes on base";
    return "proven";
}

function record(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An executed failed assertion is evidence; a suite load error or empty run is not. */
export function readVitestReport(value: unknown, exitCode: number | null): Side {
    if (!record(value) || !Array.isArray(value.testResults)) return "unavailable";
    if (
        typeof value.numRuntimeErrorTestSuites === "number" &&
        value.numRuntimeErrorTestSuites > 0
    )
        return "unavailable";
    const assertions = value.testResults.flatMap((suite: unknown) =>
        record(suite) && Array.isArray(suite.assertionResults)
            ? suite.assertionResults
            : [],
    );
    if (assertions.length === 0 || !assertions.every(record))
        return "unavailable";
    const ran = assertions.filter(
        (test) => test.status === "passed" || test.status === "failed",
    );
    if (ran.length === 0) return "unavailable";
    if (exitCode === 0 && ran.every((test) => test.status === "passed"))
        return "pass";
    const failed = ran.filter((test) => test.status === "failed");
    return failed.length > 0 &&
        failed.every(
            (test) =>
                Array.isArray(test.failureMessages) &&
                test.failureMessages.some(
                    (message: unknown) =>
                        typeof message === "string" &&
                        /\bAssertionError\b/.test(message),
                ),
        )
        ? "assertion"
        : "unavailable";
}
