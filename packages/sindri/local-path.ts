// Require a token boundary so URLs and repository folders named home stay valid.
const home =
    /(?:^|[^\w./~@-]|file:\/\/)(?:\/(?:home|Users)\/[\w.-]+\/|~\/[\w-][\w.-]*\/[\w.-]+)/u;

export function hasLocalPath(text: string) {
    return home.test(text);
}

export const localPathMessage =
    "Use a repo-relative path or name the checkout instead of a local home path.";
