import { Schema } from "effect";

export const text = Schema.String.check(Schema.isNonEmpty());
const finiteNumber = Schema.Number.check(Schema.isFinite());
export const duration = finiteNumber.check(Schema.isGreaterThanOrEqualTo(0));
export const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export const positiveCount = Schema.Int.check(Schema.isGreaterThan(0));

const pathPattern =
    /^(?![a-zA-Z]:)(?![\s\S]*\\)(?!\.{1,2}(?:\/|$))(?![\s\S]*\/\.{1,2}(?:\/|$))[^/]+(?:\/[^/]+)*$(?![\s\S])/u;
const pathText = text.check(
    Schema.isPattern(pathPattern, {
        message: "Expected a relative POSIX path without traversal",
    }),
    Schema.makeFilter(
        (path) => !path.includes("\0") || "Path contains a NUL byte",
        {
            toJsonSchema: () => ({ not: { pattern: String.raw`\u0000` } }),
        },
    ),
);
export const relativePath = pathText
    .pipe(Schema.brand("RelativePath"))
    .annotate({ identifier: "relativePath" });
export const attachmentPath = pathText
    .check(
        Schema.isPattern(/^attachments\//, {
            message: "Expected attachments/ path",
        }),
    )
    .pipe(Schema.brand("AttachmentPath"));

export const timestamp = Schema.String.check(
    Schema.isPattern(
        /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?Z$/,
    ),
    Schema.makeFilter((value) => {
        const date = new Date(value);
        return (
            (Number.isFinite(date.getTime()) &&
                date.toISOString().slice(0, 10) === value.slice(0, 10)) ||
            "Expected a valid UTC date"
        );
    }),
);
