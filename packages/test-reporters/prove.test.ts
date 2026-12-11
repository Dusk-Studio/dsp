import { describe, expect, it } from "vitest";

import { classify, readVitestReport } from "./prove.ts";

describe("test proof", () => {
    it("only proves an assertion that fails on base and passes on head", () => {
        expect(classify("assertion", "pass")).toBe("proven");
        expect(classify("pass", "pass")).toBe("passes on base");
        expect(classify("unavailable", "pass")).toBe("cannot load on base");
        expect(classify("assertion", "unavailable")).toBe("failed on head");
    });
    it("rejects load failures, empty suites and non-assertion errors", () => {
        expect(
            readVitestReport({ testResults: [{ assertionResults: [] }] }, 1),
        ).toBe("unavailable");
        expect(
            readVitestReport(
                {
                    testResults: [
                        {
                            assertionResults: [
                                {
                                    status: "failed",
                                    failureMessages: ["Error: missing fixture"],
                                },
                            ],
                        },
                    ],
                },
                1,
            ),
        ).toBe("unavailable");
        expect(
            readVitestReport(
                {
                    testResults: [
                        {
                            assertionResults: [
                                {
                                    status: "failed",
                                    failureMessages: [
                                        "AssertionError: expected 1",
                                    ],
                                },
                            ],
                        },
                    ],
                },
                1,
            ),
        ).toBe("assertion");
        expect(
            readVitestReport(
                { testResults: [{ assertionResults: [{ status: "passed" }] }] },
                0,
            ),
        ).toBe("pass");
    });
});
