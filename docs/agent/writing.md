# Writing agent docs

- Keep a line only if it prevents a mistake a capable agent would still make after reading the code, because types, tests and source already explain the implementation.
- State the rule and give one clause explaining why. Take the reason from the failure it prevents or the behavior in code so the reader can apply it to a new case.
- Include a command only when the obvious one is wrong or costly. Link to the owning package or runbook for routine commands so copies cannot drift.
- Name the check that enforces a rule, because maintainers need to find the same rule from a diagnostic or review slot.
- Give each rule one home and link to it, because copies drift. Link to shared pages in the submodule from the repo's `AGENTS.md`. Keep repo decisions in the repo and link to package READMEs for tool usage.
- Rewrite a rule in place when the decision changes, because a reader needs the current rule. Keep status and gaps in Linear and delivery proof in the PR so the doc stays usable across changes.
