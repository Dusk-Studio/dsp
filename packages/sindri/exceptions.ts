import type { KeyedDiagnostic, QualityConfig } from "./config.ts";

export function applyExceptions(
    diagnostics: KeyedDiagnostic[],
    exceptions: NonNullable<QualityConfig["exceptions"]>,
    analyzed: (rule: string, file: string) => boolean,
    checkKey: string,
): KeyedDiagnostic[] {
    const covered = new Set<KeyedDiagnostic>();
    const stale: KeyedDiagnostic[] = [];
    for (const exception of exceptions) {
        for (const [file, count] of Object.entries(exception.files)) {
            if (!analyzed(exception.rule, file)) continue;
            const findings = diagnostics.filter(
                (item) =>
                    item.file === file &&
                    `${item.tool}/${item.rule}` === exception.rule,
            );
            for (const item of findings.slice(0, count)) covered.add(item);
            if (findings.length < count) {
                stale.push({
                    checkKey,
                    tool: "sindri",
                    rule: "exception-count",
                    file,
                    line: 1,
                    message: `${exception.rule}: exception covers ${count}, found ${findings.length}. Lower or remove the count.`,
                });
            }
        }
    }
    return [...diagnostics.filter((item) => !covered.has(item)), ...stale];
}
