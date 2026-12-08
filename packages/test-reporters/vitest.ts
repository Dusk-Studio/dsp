import { isAbsolute, resolve } from "node:path";

import { Effect } from "effect";
import type { TestError } from "vitest";
import type { Reporter, TestCase, TestSpecification, Vitest } from "vitest/node";

import {
    ReportRun,
    reportError,
    reportTitle,
    type ReporterOptions,
} from "./report-run.ts";

export type { ReporterOptions } from "./report-run.ts";

type VitestReporterOptions = ReporterOptions & { kind?: "browser" };

function reportCaseError(error: TestError, moduleId: string, file: string) {
    const reported = reportError(error);
    if (reported.location || !Array.isArray(error?.stacks)) return reported;

    const frame = error.stacks.find(
        (frame) =>
            typeof frame?.file === "string" &&
            isAbsolute(frame.file) &&
            resolve(frame.file) === resolve(moduleId) &&
            Number.isSafeInteger(frame.line) &&
            frame.line > 0 &&
            Number.isSafeInteger(frame.column) &&
            frame.column > 0,
    );
    return frame
        ? {
              ...reported,
              location: { file, line: frame.line, column: frame.column },
          }
        : reported;
}

export default class VitestReport implements Reporter {
    private context!: Vitest;
    private run: ReportRun | undefined;
    private readonly reported = new Set<string>();
    private coverageFile: string | undefined;
    private completion: PromiseWithResolvers<void> | undefined;
    private closing = false;

    private readonly options: VitestReporterOptions;

    constructor(options: VitestReporterOptions = {}) {
        this.options = options;
    }

    onInit(context: Vitest) {
        this.context = context;
        context.onClose(() => {
            this.closing = true;
            if (this.run) this.finish(true);
        });
    }

    async onTestRunStart(specs: readonly TestSpecification[]) {
        await this.completion?.promise;
        if (this.closing) return;

        this.reported.clear();
        const { coverage, root } = this.context.config;
        this.coverageFile = undefined;
        if (coverage.enabled) {
            let summary = coverage.reporter.find(
                ([name]) => name === "json-summary",
            );
            if (!summary) {
                summary = ["json-summary", {}];
                coverage.reporter.push(summary);
            }
            this.coverageFile = resolve(
                coverage.reportsDirectory,
                summary[1] &&
                    "file" in summary[1] &&
                    typeof summary[1].file === "string"
                    ? summary[1].file
                    : "coverage-summary.json",
            );
        }
        this.run = new ReportRun(
            this.options,
            root,
            {
                groups: specs.length
                    ? specs.map(({ project }) => project.name)
                    : this.context.projects.map(({ name }) => name),
                files: specs.map(({ moduleId }) => moduleId),
            },
            this.options.kind === "browser" ? ["browser"] : ["unit", "db"],
        );
        this.completion = Promise.withResolvers();
    }

    onTestCaseResult(test: TestCase) {
        const run = this.run;
        const result = test.result();
        if (!run || result.state === "pending" || this.reported.has(test.id))
            return;
        this.reported.add(test.id);

        const title = [test.name];
        for (
            let parent = test.parent;
            parent.type === "suite";
            parent = parent.parent
        )
            title.unshift(parent.name);
        const { moduleId } = test.module;
        const file = run.file(moduleId);
        const identity = {
            title: reportTitle(title, file),
            file,
            module: run.module(file),
            attachments: [],
        };
        return run.write((writer) =>
            Effect.gen(function* () {
                const attempts = test.attempts();
                if (!attempts.length) {
                    const error = result.errors?.[0];
                    yield* writer.append({
                        ...identity,
                        key: test.id,
                        attempt: 1,
                        outcome: result.state,
                        durationMs: test.diagnostic()?.duration ?? 0,
                        ...(error
                            ? { error: reportCaseError(error, moduleId, file) }
                            : {}),
                    });
                }
                for (const attempt of attempts) {
                    const error = attempt.errors?.[0];
                    yield* writer.append({
                        ...identity,
                        key:
                            attempt.repeatIndex === 0
                                ? test.id
                                : `${test.id}:${attempt.repeatIndex}`,
                        attempt: attempt.retryIndex + 1,
                        outcome: attempt.state,
                        durationMs: attempt.duration,
                        ...(error === undefined
                            ? {}
                            : { error: reportCaseError(error, moduleId, file) }),
                    });
                }
            }),
        );
    }

    onTestRunEnd(
        ...[modules, unhandled, reason]: Parameters<
            NonNullable<Reporter["onTestRunEnd"]>
        >
    ) {
        const run = this.run;
        if (!run) return;
        try {
            const errors: unknown[] = [...unhandled];
            for (const module of modules) {
                errors.push(...module.errors());
                for (const suite of module.children.allSuites())
                    errors.push(...suite.errors());
                for (const test of module.children.allTests())
                    this.onTestCaseResult(test);
            }
            if (reason === "failed" && !modules.length && !errors.length)
                errors.push(new Error("Vitest ran no test modules"));
            run.write((writer) =>
                Effect.forEach(
                    errors,
                    (error) => writer.error(reportError(error)),
                    { discard: true },
                ),
            );
            if (
                reason === "interrupted" ||
                !this.coverageFile ||
                (this.context.state.getCountOfFailedTests() > 0 &&
                    !this.context.config.coverage.reportOnFailure)
            )
                this.finish(reason === "interrupted");
        } catch (error) {
            this.finish(reason === "interrupted");
            throw error;
        }
    }

    // Vitest 5.1.1 writes Istanbul reports after onTestRunEnd.
    onFinishedReportCoverage() {
        const { run, coverageFile } = this;
        if (!run || !coverageFile) return;
        try {
            run.write((writer) =>
                writer.attach({ kind: "coverage", source: coverageFile }),
            );
        } finally {
            this.finish();
        }
    }

    onProcessTimeout() {
        return this.finish(true);
    }

    private finish(interrupted = false) {
        const { run, completion } = this;
        if (!run) return;
        try {
            run.close(interrupted);
        } finally {
            if (this.run === run) {
                this.run = undefined;
                this.completion = undefined;
            }
            completion?.resolve();
        }
    }
}
