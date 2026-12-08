import { readFileSync } from "node:fs";
import { dirname } from "node:path";

import { attempt, type ReportError } from "@dusk/test-artifacts";
import type {
    FullConfig,
    FullResult,
    Reporter,
    Suite,
    TestCase,
    TestError,
    TestResult,
    TestStep,
} from "@playwright/test/reporter";
import { Effect } from "effect";

import {
    journeyMetadataName,
    journeyMetadataType,
    journeyStepActor,
    type JourneyMetadata,
} from "./journey-report.ts";
import {
    ReportRun,
    reportError,
    reportTitle,
    type ReporterOptions,
} from "./report-run.ts";

export type PlaywrightReporterOptions = ReporterOptions;
type AttemptInput = typeof attempt.Encoded;

function* journeySteps(
    steps: readonly TestStep[],
): Generator<NonNullable<AttemptInput["steps"]>[number]> {
    for (const step of steps) {
        const actor = step.annotations.find(
            ({ type }) => type === journeyStepActor,
        )?.description;
        if (
            actor &&
            step.duration >= 0 &&
            !step.annotations.some(({ type }) => type === "skip")
        ) {
            yield {
                actor,
                title: step.title,
                startedAt: step.startTime.toISOString(),
                durationMs: step.duration,
                outcome: step.error ? "failed" : "passed",
            };
        }
        yield* journeySteps(step.steps);
    }
}

export default class PlaywrightReport implements Reporter {
    private run: ReportRun | undefined;
    private multiProject = false;
    private readonly outcomes = new Map<string, AttemptInput["outcome"]>();
    private errors = 0;

    private readonly options: ReporterOptions;

    constructor(options: ReporterOptions = {}) {
        this.options = options;
    }

    onBegin(config: FullConfig, suite: Suite) {
        const tests = suite.allTests();
        const projects = suite.suites.length
            ? suite.suites.map((entry) => entry.title)
            : config.projects.map((project) => project.name);
        this.multiProject =
            config.projects.length > 1 || new Set(projects).size > 1;
        this.run = new ReportRun(
            this.options,
            config.configFile ? dirname(config.configFile) : config.rootDir,
            {
                groups: projects,
                files: tests.map((test) => test.location.file),
                planned: tests.length,
            },
            ["browser"],
        );
    }

    onTestEnd(test: TestCase, result: TestResult) {
        const run = this.run;
        if (!run || result.status === "interrupted") return;

        const title = [test.title];
        for (
            let parent = test.parent;
            parent.type === "describe" && parent.parent;
            parent = parent.parent
        )
            title.unshift(parent.title);
        const file = run.file(test.location.file);
        const project = test.parent.project()?.name;
        const key = this.multiProject
            ? JSON.stringify([project, test.id])
            : test.id;
        const outcome =
            result.status === "skipped"
                ? "skipped"
                : result.status === test.expectedStatus
                  ? "passed"
                  : "failed";
        const error = result.error
            ? reportError(result.error)
            : outcome === "failed"
              ? {
                    message: `Expected ${test.expectedStatus}, received ${result.status}`,
                }
              : undefined;
        // Playwright puts an unexpected worker exit on the running case when there is one.
        if (
            error?.message.startsWith(
                "Error: worker process exited unexpectedly (",
            )
        )
            this.writeError(error);
        this.outcomes.set(key, outcome);

        run.write((writer) =>
            Effect.gen(function* () {
                const metadataAttachment = result.attachments.find(
                    ({ name, contentType }) =>
                        name === journeyMetadataName &&
                        contentType === journeyMetadataType,
                );
                const metadata = yield* Effect.sync(
                    (): JourneyMetadata | undefined => {
                        if (!metadataAttachment) return;
                        const json =
                            metadataAttachment.body?.toString("utf8") ??
                            (metadataAttachment.path
                                ? readFileSync(metadataAttachment.path, "utf8")
                                : undefined);
                        return json === undefined ? undefined : JSON.parse(json);
                    },
                );
                const attachments: AttemptInput["attachments"][number][] = [];
                for (const item of result.attachments) {
                    const media =
                        metadata && Object.hasOwn(metadata.media, item.name)
                            ? metadata.media[item.name]
                            : undefined;
                    const kind =
                        media?.kind ??
                        (item.name === "trace"
                            ? "trace"
                            : item.contentType === "image/png"
                              ? "screenshot"
                              : undefined);
                    if (!kind || (kind !== "clip" && outcome !== "failed"))
                        continue;
                    if (
                        kind === "trace" &&
                        attachments.some((item) => item.kind === "trace")
                    )
                        continue;
                    const source = item.path
                        ? { source: item.path }
                        : item.body && {
                              body: item.body,
                              extension:
                                  kind === "trace"
                                      ? "zip"
                                      : kind === "clip"
                                        ? "webm"
                                        : "png",
                          };
                    if (!source) continue;
                    const path = yield* writer.attach({ kind, ...source });
                    if (media?.kind === "clip")
                        attachments.push({ ...media, path });
                    else if (kind !== "clip")
                        attachments.push({
                            kind,
                            path,
                            ...(media ? { actor: media.actor } : {}),
                        });
                }
                const steps = [...journeySteps(result.steps)];
                yield* writer.append({
                    key,
                    title: reportTitle(title, file),
                    file,
                    module: run.module(file),
                    outcome,
                    attempt: result.retry + 1,
                    durationMs: result.duration,
                    ...(error ? { error } : {}),
                    ...(metadata ? { actors: metadata.actors } : {}),
                    ...(steps.length ? { steps } : {}),
                    attachments,
                });
            }),
        );
    }

    onError(error: TestError) {
        this.writeError(reportError(error));
    }

    onEnd(result: FullResult) {
        if (!this.run) return;
        if (
            (result.status === "failed" || result.status === "timedout") &&
            !this.errors &&
            ![...this.outcomes.values()].includes("failed")
        )
            this.writeError({ message: `Playwright run ${result.status}` });
        this.run.close(result.status === "interrupted");
    }

    private writeError(error: ReportError) {
        this.errors++;
        this.run?.write((writer) => writer.error(error));
    }
}
