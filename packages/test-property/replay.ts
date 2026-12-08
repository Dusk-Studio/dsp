export type ReplayTarget = {
    command: string;
    file: string;
    test: string;
    runner?: "vitest" | "playwright";
    /** Complete Playwright grep title, including project, file and tags. */
    grepTitle?: string;
};

function quote(value: string): string {
    return `'${value.replaceAll("'", "'\\''")}'`;
}

function escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function replayInvocation(target: ReplayTarget) {
    const playwright = target.runner === "playwright";
    const title = playwright ? target.grepTitle : target.test;
    if (title === undefined)
        throw new Error("Playwright replay requires its complete grepTitle");
    const file = playwright ? escapeRegex(target.file) : target.file;
    return `${target.command} ${quote(file)} ${playwright ? "--grep" : "-t"} ${quote(`^${escapeRegex(title)}$`)}`;
}

export function replayPath(path: string | null): string {
    return `TEST_PROPERTY_PATH=${quote(path ?? "")}`;
}
