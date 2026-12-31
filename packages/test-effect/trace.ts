import { Effect, Equal, Tracer } from "effect";

export function makeTestTracer() {
    const spans: Tracer.Span[] = [];
    const tracer = Tracer.make({
        span(options) {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);
            return span;
        },
    });
    const query = (name: string) =>
        spans.filter(
            (span) => span.name === name && span.status._tag === "Ended",
        );

    return {
        trace: <A, E, R>(program: Effect.Effect<A, E, R>) =>
            program.pipe(
                Effect.withTracer(tracer),
                Effect.withTracerEnabled(true),
            ),
        query,
        assertCount(name: string, expected: number) {
            const count = query(name).length;
            if (count !== expected) {
                throw new Error(
                    `Expected ${expected} completed ${name} spans, got ${count}.`,
                );
            }
        },
        assertAttributes(
            name: string,
            expected: Readonly<Record<string, unknown>>,
        ) {
            const matches = query(name);
            if (!matches.length)
                throw new Error(`No completed ${name} spans to check.`);
            for (const [index, span] of matches.entries()) {
                for (const [key, value] of Object.entries(expected)) {
                    if (
                        !span.attributes.has(key) ||
                        !Equal.equals(span.attributes.get(key), value)
                    ) {
                        throw new Error(
                            `Attribute ${key} missing or incorrect on ${name} span #${index + 1}.`,
                        );
                    }
                }
            }
        },
    };
}
