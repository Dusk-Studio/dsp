# Review

## Walk the changed behavior

- Start from the PR's contract and trace affected actors, entry points, owners and consumers, because a fix can reach the intended caller and leave another path broken. Include reverse transitions, retry or replay where the workflow supports them, because stored state can outlive the first request.
- Trace critical invariants such as authority, credentials and schema and require focused proof at the enforcing boundary, because failure can expose or lose data. Follow shared contracts through their consumers, because proof at the owner cannot show whether downstream callers still agree.
- Skip untouched cleanup and generated output unless they affect the changed path. Read generated migrations, relevant dependency pins and active policy changes when they govern the result, because a generated change can still alter rollout behavior or a contract.
- Lead with concrete findings in severity order. Give the file and line, failing scenario, consequence and smallest justified fix, because the author needs enough evidence to reproduce and address the defect. Distinguish inspection from runtime evidence and name material paths left unverified.
- The babysitter records recurring findings in Linear, because a repeated mistake can justify a shared rule or check.

## Run path-bound checks

- Give every PR a general review and run each matching check in its own `agent-review/<file>` slot, because a general verdict can hide a missed boundary. Use the filename stem for `<file>`. The reviewer App also publishes an aggregate `agent-review/gate` status on the current head. It passes only when every required slot passed, no blocker is open, and the review still matches the PR's base and contract. The merge gate is `dawn-reviewer gate <owner/repo>#<n> --head <sha>` printing `OK <sha>`, because the verifier checks the aggregate, every required slot, the App as their creator, and the current base and contract in one place. A comment, a label, or a claimed delegation can't stand in for it. Required CI checks still apply, and `special-hold`, `needs-dusk` and any `risk:critical` council are checked last.
- Read checks, opt-outs, risk rules and holds from the PR base so a PR cannot change the policy that governs it. In a product repo, read shared policy at the commit recorded by the base's `packages/dusk-shared` gitlink. Treat absent repo policy files as empty. Block review if policy cannot be read.
- Find shared checks in [checks/](checks/), repo checks in `.agents/review/checks/` and shared check opt-outs in the repo's `REVIEW.md`. Match changed paths relative to the repo's Git root against `paths.include` and then `paths.exclude`, because a check should run only on the diff it owns.
- Resolve `standard` relative to the check file and read its linked section. Limit requests to `asks`, because authors and reviewers work from the same rule. A narrow check addresses violations introduced by the diff. The general reviewer handles [approvability](approvability.md).

## Server boundaries

- Identify the caller at every changed route, action, remote, callback or job entry point. Authenticate before protected work and check the owning policy for both action and target, because an identity or service credential alone grants neither. Refuse when identity, scope or state is unknown.
- Enforce tenant and resource scope on reads and writes, including children, aggregates, exports and derived data, because authorizing the parent does not scope the rest of the query. Recheck scope and state at the [durable write boundary](drizzle.md#fence-durable-transitions) when they can change concurrently.
- Follow the [input decoding rule](effect.md#contracts-and-failures). Bound processing size and cost, allowlist destinations and apply origin, rate or replay controls where the side effect needs them, because type validation alone cannot guard where or how often a request acts.
- Project only the fields authorized for the caller and return safe errors with a safe reference, because data fields and errors can reveal private records. Follow the [refusal proof rule](testing.md#prove-refusals).
- Guard test-only endpoints with test mode, the actual loopback address and the configured test secret, because the route bypasses normal entry conditions. [Test-route guards](../../packages/test-browser/README.md#sveltekit-server-helpers).
