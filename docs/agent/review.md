# Review

Forseti classifies each pushed head from its diff and contract. Paths are hints for where to look, never the risk decision.

- `risk:normal`: UI, copy, display, tests and behavior-preserving refactors.
- `risk:high`: a decision changes: who may act or read, what is charged, when work runs, which durable records are written or deleted, migrations, state transitions or idempotency.
- `pr:needs-dusk`: the intended behavior of a decision change is not settled by the issue or docs. Name the question and recommendation in the PR. Use this rarely. Remove it once Dusk settles the decision.

Only red required checks or tests, and `risk:high` together with `pr:needs-dusk`, block a merge. Pending required CI still needs to finish. Findings are advisory.

The size workflow assigns `size:XS`, `size:S`, `size:M`, `size:L`, `size:XL` or `size:XXL` from effective changed lines. Whitespace-only changes do not count. Test files do not count in mixed PRs; test-only PRs count their test lines. The thresholds are 10, 30, 100, 500 and 1,000 lines.

Normal XS and S PRs merge on green CI without waiting for review. Their findings become follow-ups. Normal M and larger PRs wait for the review report, then fix findings in one push. High-risk PRs get a full review at any size. They still block only for CI or `pr:needs-dusk`.

Forseti posts one initial review per PR as comments. Later pushes recheck only its open findings on Terra and raise nothing new. The reviewer receives a context bundle with the diff, contract, sources, proof and CI hints. Required CI runs by affected paths; docs-only changes run no tests. Risk labels never select CI.

This is the shared review policy. A repository may keep `.agents/review/decision-code.md` as a short map of where its decisions live. It does not keep its own review checks, slots or hold policy.
