import type { Attempt, Case, Report } from "./report-schema.ts";

export function foldCases(attempts: readonly Attempt[]): Case[] {
    const byKey = new Map<string, { last: Attempt; earlier: Attempt[] }>();
    for (const attempt of attempts) {
        const previous = byKey.get(attempt.key);
        if (previous) {
            previous.earlier.push(previous.last);
            previous.last = attempt;
        } else {
            byKey.set(attempt.key, { last: attempt, earlier: [] });
        }
    }
    return Array.from(byKey.values(), ({ last, earlier }) => ({
        ...last,
        outcome:
            last.outcome === "passed" && last.attempt > 1
                ? "flaky"
                : last.outcome,
        attempts: earlier,
    }));
}

export function caseTotals(cases: readonly Case[]): Report["totals"] {
    const totals = { passed: 0, failed: 0, flaky: 0, skipped: 0 };
    for (const item of cases) totals[item.outcome]++;
    return totals;
}
