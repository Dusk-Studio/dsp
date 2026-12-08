/** JSON objects at harness protocol boundaries. */
export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function isStringRecord(value: unknown): value is Record<string, string> {
    return (
        isRecord(value) &&
        Object.values(value).every((item) => typeof item === "string")
    );
}

/** Runtime-loaded protocol modules must provide every pinned callable export. */
export function isCallableModule<K extends string>(
    value: unknown,
    names: readonly K[],
): value is Record<K, (...args: unknown[]) => unknown> {
    return (
        isRecord(value) &&
        names.every((name) => typeof value[name] === "function")
    );
}
