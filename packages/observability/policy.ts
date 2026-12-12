export const REDACTED = "[REDACTED]";

/**
 * What every signal loses before it leaves the process. Products extend the
 * key and value patterns; they never remove the defaults.
 */
export type RedactionPolicy = {
    /** Attribute keys whose whole value is a credential. Matched per key. */
    readonly secretKeys: ReadonlyArray<RegExp>;
    /** Credential shapes replaced inside any string value. */
    readonly secretValues: ReadonlyArray<readonly [RegExp, string]>;
    readonly maxAttributes: number;
    readonly maxStringLength: number;
};

const defaultSecretKeys: ReadonlyArray<RegExp> = [
    /(?:^|[._-])(?:authorization|proxy[._-]authorization|cookie|set[._-]cookie)$/i,
    /(?:^|[._-])(?:password|passwd|passphrase|secret|client[._-]?secret)$/i,
    /(?:^|[._-])(?:token|access[._-]?token|refresh[._-]?token|id[._-]?token|session[._-]?token|bearer)$/i,
    /(?:^|[._-])(?:api[._-]?key|apikey|x[._-]api[._-]key|private[._-]?key|signing[._-]?key|credentials?)$/i,
    /(?:^|[._-])(?:connection[._-]?string|database[._-]?url|dsn)$/i,
];

const defaultSecretValues: ReadonlyArray<readonly [RegExp, string]> = [
    [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
    [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi, `$1${REDACTED}@`],
    [
        /([?&;](?:token|access_token|refresh_token|id_token|api[._-]?key|key|secret|password|signature|sig|code|x-amz-signature|x-amz-credential|x-amz-security-token)=)[^&#\s"']+/gi,
        `$1${REDACTED}`,
    ],
    [
        /(["']?(?:password|passwd|secret|client_secret|token|api[._-]?key|authorization)["']?\s*[:=]\s*["']?)[^"'\s&,;}]+/gi,
        `$1${REDACTED}`,
    ],
    [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, REDACTED],
    [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g, REDACTED],
    [/\bre_[A-Za-z0-9_]{16,}\b/g, REDACTED],
    [/\b(?:ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{16,}\b/g, REDACTED],
    [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, REDACTED],
    [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED],
];

export const defaultRedactionPolicy: RedactionPolicy = {
    secretKeys: defaultSecretKeys,
    secretValues: defaultSecretValues,
    maxAttributes: 128,
    maxStringLength: 4096,
};

/** Adds product patterns to the defaults. */
export function extendRedactionPolicy(extra: {
    readonly secretKeys?: ReadonlyArray<RegExp>;
    readonly secretValues?: ReadonlyArray<readonly [RegExp, string]>;
    readonly maxAttributes?: number;
    readonly maxStringLength?: number;
}): RedactionPolicy {
    return {
        secretKeys: [...defaultSecretKeys, ...(extra.secretKeys ?? [])],
        secretValues: [...defaultSecretValues, ...(extra.secretValues ?? [])],
        maxAttributes:
            extra.maxAttributes ?? defaultRedactionPolicy.maxAttributes,
        maxStringLength:
            extra.maxStringLength ?? defaultRedactionPolicy.maxStringLength,
    };
}

export function redactString(policy: RedactionPolicy, value: string): string {
    let result = value;
    for (const [pattern, replacement] of policy.secretValues) {
        result = result.replace(pattern, replacement);
    }
    return result.length > policy.maxStringLength
        ? `${result.slice(0, policy.maxStringLength)}…`
        : result;
}

export function isSecretKey(policy: RedactionPolicy, key: string): boolean {
    // A global or sticky pattern keeps lastIndex between calls; match with a fresh copy.
    return policy.secretKeys.some((pattern) =>
        new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, "")).test(key),
    );
}
