import { defineRule, type ESTree } from "@oxlint/plugins";

const TS_FILE_PATTERN = /\.[cm]?tsx?$/u;
const DIRECTIVE_PATTERN =
    /^\s*(?:(?:oxlint|eslint)-|@ts-|@effect-diagnostics|prettier-ignore|biome-ignore|c8 |istanbul |#(?:end)?region)/u;
const DIVIDER_LINE_PATTERN = /^(?:[-=*#~_/+]{3,}.*|.*[-=*#~_]{3,})$/u;
const TEST_STEP_PATTERN = /^(?:arrange|act|assert|given|when|then)\s*[:.]?$/iu;
const TASK_MARKER_PATTERN = /\b(?:TODO|FIXME|XXX|HACK)\b/u;
const TEST_MARKER_PATTERN = /^\s*(?:regression|quarantine):/u;
const TASK_LINK_PATTERN = /#\d+|https?:\/\//u;
const BARE_ISSUE_REF_PATTERN = /(?<![\w/&#-])#[1-9]\d{2,4}(?![\w-])/u;
const CODE_SPAN_PATTERN = /`[^`]*`/gu;
const PUBLIC_BOILERPLATE_PATTERN =
    /^@public\s+Service construction is part of the canonical/u;
const MAX_COMMENT_LINES = 4;
const LICENSE_PATTERN = /^!|@license|\bcopyright\b|\bSPDX-License-Identifier\b/iu;
const JSDOC_TYPE_PATTERN = /^@(?:param|returns?|type|typedef)\s+\{/u;
const EMPTY_JSDOC_TAG_PATTERN = /^@(?:param(?:\s+\[?[\w$.]+\]?)?|returns?)$/u;
const COMMENTED_CODE_PATTERN =
    /^(?:(?:(?:const|let|var)\s+[\w${}[\], ]+=.*|import\s.+\sfrom\s+["'].+["']|(?:await\s+|return\s+)?[\w$.]+\(.*\)|[\w$.[\]]+\s*=\s*.+);|(?:if|for|while|switch)\s*\(.*\)\s*\{|\}(?:\s*else\s*\{)?)$/u;
const DECLARATION_PATTERN =
    /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:static\s+)?(?:readonly\s+)?(?:(?:const|let|var|function\*?|class|interface|type|enum)\s+)?([A-Za-z_$][\w$]*)\s*[?!]?\s*[:=(<{]/u;
const FILLER_WORDS = new Set(
    "a an the of for to in on at by with from and or is are be this that it its as get set return create new current value given whether".split(
        " ",
    ),
);

const stem = (word: string) =>
    word.length > 3 ? word.replace(/([^s])s$/u, "$1") : word;
const words = (text: string) =>
    (text.toLowerCase().match(/[a-z0-9]+/gu) ?? [])
        .filter((word) => !FILLER_WORDS.has(word))
        .map(stem)
        .filter((word) => !FILLER_WORDS.has(word));
const identifierWords = (name: string) =>
    words(
        name
            .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
            .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2"),
    );

const commentLines = (comment: ESTree.Comment) =>
    comment.value
        .split("\n")
        .map((line) => line.replace(/^\s*\*?\s?/u, "").trim())
        .filter((line) => line !== "");

export default defineRule({
    meta: {
        type: "suggestion",
        docs: {
            description:
                "Reject comments that only repeat the code, divide sections, or narrate tests.",
        },
    },
    create(context) {
        const { sourceCode } = context;
        const isTypeScript = TS_FILE_PATTERN.test(context.filename);

        const groups: Array<{
            first: ESTree.Comment;
            last: ESTree.Comment;
            lines: string[];
        }> = [];
        for (const comment of sourceCode.getAllComments()) {
            if (DIRECTIVE_PATTERN.test(comment.value)) continue;
            const group = groups.at(-1);
            if (
                comment.type === "Line" &&
                group?.last.type === "Line" &&
                group.last.loc.end.line + 1 === comment.loc.start.line &&
                group.last.loc.start.column === comment.loc.start.column
            ) {
                group.last = comment;
                group.lines.push(...commentLines(comment));
            } else {
                groups.push({
                    first: comment,
                    last: comment,
                    lines: commentLines(comment),
                });
            }
        }

        const restatesNextName = (
            lastLine: number,
            lines: ReadonlyArray<string>,
        ) => {
            if (lines.some((line) => line.startsWith("@"))) return false;
            const name = DECLARATION_PATTERN.exec(
                sourceCode.lines[lastLine] ?? "",
            )?.[1];
            if (name === undefined) return false;
            const content = words(lines.join(" "));
            if (content.length === 0 || content.length > 6) return false;
            const nameWords = new Set(identifierWords(name));
            return content.every((word) => nameWords.has(word));
        };

        const problem = ({ first, last, lines }: (typeof groups)[number]) => {
            if (lines.length === 0) return;
            const text = lines.join("\n");
            const isLine = first.type === "Line";
            if (lines.some((line) => DIVIDER_LINE_PATTERN.test(line))) {
                return "Remove the section divider.";
            }
            if (
                isLine &&
                lines.length === 1 &&
                TEST_STEP_PATTERN.test(lines[0] ?? "")
            ) {
                return "Drop the test step label.";
            }
            if (TASK_MARKER_PATTERN.test(text) && !TASK_LINK_PATTERN.test(text)) {
                return "Link the issue that tracks this, or drop the marker.";
            }
            if (
                !TASK_MARKER_PATTERN.test(text) &&
                !TEST_MARKER_PATTERN.test(text) &&
                BARE_ISSUE_REF_PATTERN.test(text.replace(CODE_SPAN_PATTERN, ""))
            ) {
                return "Keep the reason and remove the bare issue number.";
            }
            if (
                isTypeScript &&
                lines.some((line) => JSDOC_TYPE_PATTERN.test(line))
            ) {
                return "Keep the type in TypeScript alone.";
            }
            if (lines.some((line) => PUBLIC_BOILERPLATE_PATTERN.test(line))) {
                return "Keep `@public` and remove the boilerplate.";
            }
            if (lines.some((line) => EMPTY_JSDOC_TAG_PATTERN.test(line))) {
                return "Drop the JSDoc tag that has no description.";
            }
            if (
                isLine &&
                lines.every((line) => COMMENTED_CODE_PATTERN.test(line))
            ) {
                return "Delete commented-out code.";
            }
            if (restatesNextName(last.loc.end.line, lines)) {
                return "Explain why or remove the comment repeating the name below.";
            }
            if (lines.length > MAX_COMMENT_LINES && !LICENSE_PATTERN.test(text)) {
                return `Cut this to ${MAX_COMMENT_LINES} lines or fewer.`;
            }
            return undefined;
        };

        return {
            Program() {
                for (const group of groups) {
                    const message = problem(group);
                    if (message === undefined) continue;
                    context.report({
                        loc: {
                            start: group.first.loc.start,
                            end: group.last.loc.end,
                        },
                        message,
                    });
                }
            },
        };
    },
});
