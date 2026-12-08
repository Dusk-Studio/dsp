import {
    copyFileSync,
    existsSync,
    mkdirSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { inspect } from "node:util";

import {
    mimirConfig,
    openReport,
    type MimirConfig,
    type ReportError,
} from "@dusk/test-artifacts";
import * as NodePath from "@effect/platform-node/NodePath";
import { Effect, FileSystem, PlatformError, Schema } from "effect";
import picomatch from "picomatch";

type Writer = Effect.Success<ReturnType<typeof openReport>>;

export function reportTitle(segments: string[], file: string): string[] {
    const title = segments.filter(Boolean);
    return title.length ? title : [basename(file)];
}

// Vitest can exit one millisecond after a signal. Keep writer I/O synchronous
// so a signal can close the report before the runner exits.
function fileOperation(method: string, operation: () => void) {
    return Effect.try({
        try: operation,
        catch: (cause) =>
            PlatformError.systemError({
                _tag: "Unknown",
                module: "FileSystem",
                method,
                description:
                    cause instanceof Error ? cause.message : String(cause),
                cause,
            }),
    });
}

const reportFiles = FileSystem.layerNoop({
    copyFile: (source, target) =>
        fileOperation("copyFile", () => copyFileSync(source, target)),
    makeDirectory: (path, options) =>
        fileOperation("makeDirectory", () => {
            mkdirSync(path, options);
        }),
    rename: (from, to) => fileOperation("rename", () => renameSync(from, to)),
    remove: (path, options) =>
        fileOperation("remove", () => rmSync(path, options)),
    writeFile: (path, body, options) =>
        fileOperation("writeFile", () => writeFileSync(path, body, options)),
    writeFileString: (path, body, options) =>
        fileOperation("writeFileString", () =>
            writeFileSync(path, body, options),
        ),
});

type Group = MimirConfig["groups"][number];

export type ReporterOptions = {
    suite?: string;
    projectRoot?: string;
};

const decodeConfig = Schema.decodeUnknownSync(
    Schema.fromJsonString(mimirConfig),
    {
        onExcessProperty: "error",
    },
);

export function recording() {
    return process.env.DUSK_RECORD === "1";
}

function prLink() {
    const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_REF } = process.env;
    const number = /^refs\/pull\/(\d+)\/(?:merge|head)$/.exec(
        GITHUB_REF ?? "",
    )?.[1];
    if (GITHUB_SERVER_URL && GITHUB_REPOSITORY && number)
        return `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/pull/${number}`;
}

export function reportError(error: unknown): ReportError {
    if (typeof error !== "object" || error === null)
        return { message: String(error) };
    const { message, stack, location } = error as {
        message?: unknown;
        stack?: unknown;
        location?: ReportError["location"];
    };
    const value = "value" in error ? error.value : undefined;
    return {
        message: typeof message === "string" ? message : inspect(value ?? error),
        ...(typeof stack === "string" ? { stack } : {}),
        ...(location?.file && location.line > 0 && location.column > 0
            ? { location }
            : {}),
    };
}

export class ReportRun {
    private readonly writer: Writer;
    private closed = false;
    private readonly matchers: {
        id: string;
        matches: (file: string) => boolean;
    }[];
    readonly root: string;

    constructor(
        options: ReporterOptions,
        runnerRoot: string,
        selected: {
            groups: readonly string[];
            files: readonly string[];
            planned?: number;
        },
        kinds: readonly Group["kind"][],
    ) {
        let root = resolve(options.projectRoot ?? runnerRoot);
        while (!options.projectRoot && !existsSync(join(root, "mimir.json"))) {
            const parent = dirname(root);
            if (parent === root)
                throw new Error(`Could not find mimir.json from ${runnerRoot}`);
            root = parent;
        }
        this.root = root;
        const config = decodeConfig(
            readFileSync(join(root, "mimir.json"), "utf8"),
        );
        const compatible = config.groups.filter(({ kind }) =>
            kinds.includes(kind),
        );
        const names = [...new Set(selected.groups)];
        const groups = options.suite
            ? [options.suite]
            : names.some(Boolean)
              ? names.filter(Boolean)
              : compatible.length === 1
                ? [compatible[0]!.name]
                : [];
        const kind = compatible.find(({ name }) => name === groups[0])?.kind;
        if (
            !kind ||
            groups.some(
                (group) =>
                    !compatible.some(
                        (item) => item.name === group && item.kind === kind,
                    ),
            )
        )
            throw new Error(
                `Select groups of one kind in mimir.json. Selected groups: ${groups.join(", ") || "(none)"}`,
            );
        this.matchers = config.modules.map(({ id, globs }) => ({
            id,
            matches: picomatch([...globs], { dot: true }),
        }));
        const pr = prLink();
        this.writer = Effect.runSync(
            openReport({
                root,
                project: config.project,
                projectName: config.name,
                modules: config.modules.map(({ id, name }) => ({ id, name })),
                kind: kind === "browser" && recording() ? "recording" : kind,
                groups,
                files: [
                    ...new Set(selected.files.map((file) => this.file(file))),
                ],
                command: process.argv
                    .map((arg) =>
                        /^[\w./:@=,+-]+$/u.test(arg)
                            ? arg
                            : `'${arg.replaceAll("'", "'\\''")}'`,
                    )
                    .join(" "),
                ...(selected.planned === undefined
                    ? {}
                    : { planned: selected.planned }),
                ...(pr === undefined ? {} : { pr }),
            }).pipe(Effect.provide(reportFiles), Effect.provide(NodePath.layer)),
        );
        process.prependListener("SIGINT", this.onSignal);
        process.prependListener("SIGTERM", this.onSignal);
    }

    file(path: string) {
        return relative(this.root, path).split(sep).join("/");
    }

    module(file: string) {
        return this.matchers.find(({ matches }) => matches(file))?.id ?? "other";
    }

    write<A, E>(operation: (writer: Writer) => Effect.Effect<A, E, never>) {
        if (!this.closed) Effect.runSync(operation(this.writer));
    }

    close(interrupted = false) {
        if (this.closed) return;
        this.closed = true;
        try {
            Effect.runSync(this.writer.close({ interrupted }));
        } finally {
            process.off("SIGINT", this.onSignal);
            process.off("SIGTERM", this.onSignal);
        }
    }

    private onSignal = (signal: "SIGINT" | "SIGTERM") => {
        const runnerHandlesSignal = process.listenerCount(signal) > 1;
        try {
            this.close(true);
        } catch (error) {
            console.error(error);
            process.exitCode = 1;
        } finally {
            if (!runnerHandlesSignal) process.kill(process.pid, signal);
        }
    };
}
