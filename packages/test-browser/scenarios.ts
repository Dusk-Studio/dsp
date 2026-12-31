import { Schema } from "effect";

const Attempt = Schema.Struct({
    status: Schema.optionalKey(Schema.String),
    steps: Schema.Array(
        Schema.Struct({
            api: Schema.String,
            label: Schema.optionalKey(Schema.String),
            status: Schema.String,
        }),
    ),
    error: Schema.optionalKey(
        Schema.Struct({ code: Schema.String, message: Schema.String }),
    ),
    artifacts: Schema.optionalKey(
        Schema.Array(
            Schema.Struct({
                kind: Schema.String,
                path: Schema.optionalKey(Schema.String),
            }),
        ),
    ),
});
const isReport = Schema.is(
    Schema.Struct({
        run: Schema.Struct({
            results: Schema.Array(
                Schema.Struct({
                    titlePath: Schema.Array(Schema.String),
                    attempts: Schema.Array(Attempt),
                }),
            ),
        }),
    }),
);

// Joining or redacting path segments is lossy. Keep identity out of JSON.
const titlePath = Symbol("titlePath");

export interface SideResult {
    readonly [titlePath]: readonly string[];
    readonly sha: string;
    readonly title: string;
    readonly status: "passed" | "failed" | "app" | "scenario";
    readonly message: string;
    readonly steps: ReadonlyArray<{ step: string; status: string }>;
    readonly captures: readonly string[];
    readonly videos: readonly string[];
}

const redact = (text: string) =>
    text.replace(/token=[^\s&#]*/gi, "token=[redacted]");

export function readSide(
    sha: string,
    resultsDir: string,
    report: unknown,
    runnerExit: number | null,
): SideResult {
    const unavailable = (message: string): SideResult => ({
        sha,
        [titlePath]: [],
        title: "",
        status: "app",
        message,
        steps: [],
        captures: [],
        videos: [],
    });
    if (!isReport(report)) return unavailable("Missing or invalid report.json");
    // Discovery lists every test. An empty attempts array is its entire alibi.
    const executed = report.run.results.filter((r) => r.attempts.length > 0);
    const result = executed[0];
    const attempt = result?.attempts[0];
    if (!result || !attempt || executed.length !== 1)
        return unavailable(`Expected exactly one test, ran ${executed.length}`);
    if (result.attempts.length !== 1)
        return unavailable("A proof requires a single attempt. Disable retries.");
    const title = redact(result.titlePath.join(" > "));
    if (!result.titlePath.some((segment) => segment.trim()))
        return unavailable("Missing scenario title");

    const files = (kind: string) =>
        (attempt.artifacts ?? []).flatMap((artifact) => {
            const path = artifact.path;
            if (
                artifact.kind !== kind ||
                !path ||
                /[\\<>|\r\n]/.test(path) ||
                path
                    .split("/")
                    .some((part) => !part || part === "." || part === "..") ||
                redact(path) !== path
            )
                return [];
            return [`${resultsDir}/${path}`];
        });
    const details = {
        sha,
        [titlePath]: [...result.titlePath],
        title,
        steps: attempt.steps.map(({ api, label, status }) => ({
            step: redact(label ? `${api} ${label}` : api),
            status: redact(status),
        })),
        captures: files("screenshot"),
        videos: files("video"),
    };

    const { error, status } = attempt;
    if (status === "passed" && !error && runnerExit === 0) {
        if (attempt.steps.some((step) => step.status === "failed"))
            return {
                ...details,
                status: "scenario",
                message: "Passing test reported a failed step",
            };
        return { ...details, status: "passed", message: "" };
    }
    if (error) {
        const assertion =
            status === "failed" &&
            error.code === "ASSERTION_FAILED" &&
            runnerExit === 1;
        return {
            ...details,
            status: assertion ? "failed" : "scenario",
            message: redact(`${error.code}: ${error.message}`),
        };
    }
    return {
        ...details,
        status: status === "passed" ? "scenario" : "app",
        message: redact(
            `Test ended ${status ?? "without a status"} (exit ${runnerExit})`,
        ),
    };
}

function verdict(base: SideResult, head: SideResult): [0 | 1 | 2 | 3, string] {
    for (const side of [base, head]) {
        const name = side === base ? "base" : "head";
        if (side.status === "app") return [2, `Could not run on ${name}.`];
        if (side.status === "scenario")
            return [3, `Check the scenario harness on ${name}.`];
    }
    if (
        base[titlePath].length !== head[titlePath].length ||
        base[titlePath].some((segment, i) => segment !== head[titlePath][i])
    )
        return [3, "The two runs selected different tests."];
    if (base.status === "passed")
        return [
            1,
            head.status === "passed"
                ? "The scenario passes on base too."
                : "Head breaks a passing scenario.",
        ];
    if (head.status === "failed")
        return [1, "The assertion still fails on head."];
    return [0, "The assertion fails on base and passes on head."];
}

const cell = (text: string) =>
    text.replaceAll("|", "\\|").replaceAll("<", "&lt;").replace(/\r?\n/g, "<br>");

function captures(side: SideResult) {
    const groups = new Map<string, string[]>();
    for (const file of side.captures) {
        const label = file
            .slice(file.lastIndexOf("/") + 1)
            .replace(/^\d+-/, "")
            .replace(/\.\w+$/, "")
            .replaceAll("-", " ");
        const group = groups.get(label) ?? [];
        group.push(file);
        groups.set(label, group);
    }
    return groups;
}

export function buildProof(
    base: SideResult,
    head: SideResult,
    link: (path: string) => string = (path) => path,
) {
    const [exitCode, reason] = verdict(base, head);
    const summary = `${exitCode === 0 ? "Proven" : "Not proven"}. ${reason}`;
    const before = captures(base);
    const after = captures(head);
    const labels = new Set([...before.keys(), ...after.keys()]);
    const image = (path: string | undefined, label: string) =>
        path ? `![${cell(label)}](<${link(path)}>)` : "";
    const outcome = (side: SideResult) =>
        side.message ? `${side.status}<br>${cell(side.message)}` : side.status;
    const markdown = [
        `### ${cell(head.title || base.title || "Scenario")}`,
        "",
        `**${summary}**`,
        "",
        `| | Base \`${base.sha.slice(0, 10)}\` | Head \`${head.sha.slice(0, 10)}\` |`,
        "| --- | --- | --- |",
        `| Result | ${outcome(base)} | ${outcome(head)} |`,
    ];
    for (const label of labels) {
        const left = before.get(label) ?? [];
        const right = after.get(label) ?? [];
        for (let i = 0; i < Math.max(left.length, right.length); i++) {
            markdown.push(
                `| ${cell(label)} | ${image(left[i], "Base " + label)} | ${image(right[i], "Head " + label)} |`,
            );
        }
    }
    const videos = (side: SideResult) =>
        side.videos
            .map((file, i) => `[Video ${i + 1}](<${link(file)}>)`)
            .join("<br>");
    if (base.videos.length || head.videos.length)
        markdown.push(`| Recording | ${videos(base)} | ${videos(head)} |`);
    return {
        exitCode,
        verdict: summary,
        base,
        head,
        captures: [...base.captures, ...head.captures],
        videos: [...base.videos, ...head.videos],
        markdown: markdown.join("\n") + "\n",
    };
}
