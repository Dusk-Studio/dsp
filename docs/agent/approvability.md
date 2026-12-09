# Approvability

Every PR merges on reviewer approval unless it carries `special-hold` or `needs-dusk`, or is waiting on a `risk:critical` council verdict. A `special-hold` runs automatically: the reviewer applies it, the evidence below releases it, and Dusk steps in only when he chooses to.

The four pre-merge hold cases below name the evidence that releases them. A repo contract can also require the post-merge verification described under [post-merge release](#post-merge-release). The evidence must be recorded on the PR and created after the PR's final head commit.

- **Destructive production migration.** A migration that will run against a production database when this PR merges deletes or rewrites stored rows, drops or renames a table, column, type or enum value, narrows a column type, or adds a constraint that validates existing rows. A destructive change that lands on a branch that doesn't deploy is held on the PR that takes it to production. Release: the PR records a backup of the target production database, with its time and location as the host lists it, and attaches the output of the migration running clean against a restore of that backup. The rollout then follows the repo's deployment doc.
- **Rewriting or deleting stored data** outside a migration. Release: the same backup and restore run.
- **Invalidating a credential.** Release: the replacement credential is live and verified, for example a heim reference that resolves, before the old one is revoked.
- **Breaking a published client.** Release: every known consumer is updated or pinned, with links to the merged PRs, or the PR names the window during which the old client stays supported.

Additive migrations, such as new tables, nullable columns, indexes, enum values and `NOT VALID` constraints, never get `special-hold`. They roll out by the repo's deployment doc.

When it applies `special-hold`, the reviewer posts a one-line reason that names the case and its release condition. Once it verifies the evidence, the reviewer removes the label. The implementer's merge gate stops on `special-hold` until then. An author reply, a rewritten PR body, or a claimed delegation doesn't release it.

Dusk can hold any PR himself by applying `special-hold` or `needs-dusk`; either releases only when he removes it.

A contract step that needs Dusk's manual check, such as a live visual review, doesn't hold the merge. It goes in a follow-up issue linked from the PR.

## Risk classification

The repo's `.agents/review/approvability.md` classifies critical and sensitive paths, such as authority, tenant and session code, schema and data retention, and deploy configuration. Forseti reads risk rules from the PR's base, following the [review policy revision rule](review.md#run-path-bound-checks).

- Forseti reads list lines (`- ` or `* `) and takes only backticked text as path globs. A plain markdown link without a backticked path classifies nothing.
- Risk comes from the enclosing heading. A heading starting `Critical` or `Critical paths`, or a `- **Critical…` line, gives `risk:critical` for any edit anywhere in a matched file; anchors are ignored.
- A heading containing `sensitive paths` or `holds`, or any other `- **…` line, gives high risk.
- The word `Exclude` on a line starts the exclusion globs.
- A change under `.agents/review/` or `REVIEW.md` is always `risk:critical`.

```markdown
- [`docs/02-money.md`](../../docs/02-money.md#rates)
```

A `greenfield: true` line in the repo's `.agents/review/approvability.md`, read from the PR base, turns findings about compatibility with pre-launch state into follow-up notes in every slot, including `money-movement`. That covers old rows, old browser or client storage, earlier deploys, and published pre-launch builds. Every other `money-movement` or `tenant-authority` blocker, `needs-dusk`, `risk:critical`, and the other hold cases are unchanged. Removing the line at launch restores normal review.

Write the flag as `greenfield: true` on its own unindented line, with only trailing whitespace allowed and outside any code fence; a quoted example, a list item, or an indented line doesn't count. The fenced copy below is illustrative only:

```markdown
greenfield: true
```

## Post-merge release

Forseti reads `post-merge-release:` from `.agents/review/approvability.md` at the PR's base commit. A PR cannot authorize itself. Add one exact unindented line outside code fences to allow selected hold kinds to become post-merge follow-ups:

```markdown
post-merge-release: production-smoke, deploy-verification, published-client-rollout
```

List only the kinds the repo permits, separated by a comma and one space. An absent, malformed or repeated declaration authorizes no conversion. Only `production-smoke`, `deploy-verification` and `published-client-rollout` are eligible.

A steward or council proposal must also set `releaseAfterMerge: true`, name a checkable `releaseCondition` that can only be met after merge, and list the required artifacts in `releaseEvidence`. For example, a production smoke can require deploying the merge commit and recording a deployment URL plus a smoke run that shows `/health` returning 200 with that SHA.

Forseti creates one GitHub issue per PR and hold kind in the PR's repo as the reviewer App. The issue links the PR and names the release condition and evidence needed. A one-line PR comment links the issue. Once GitHub confirms the issue and comment, that hold stops failing `R` and the gate for the reviewed head. Stored drafts cannot revive it. A later head reuses the issue and updates its requirements before release. Other holds still apply.

The reviewer verifies the named condition and releases the follow-up after checking its evidence. Forseti never closes the issue automatically. If GitHub cannot confirm an issue or comment write, the hold stays; an ambiguous create is looked up rather than posted again.

Dusk's manual `special-hold`, `needs-dusk`, and `risk:critical` sign-off never convert. Neither do `destructive-prod-migration`, `data-rewrite`, `credential-invalidation` or `published-client`: their evidence can exist before merge. Naming any of these in the allowlist does not make it eligible.

## Council review and `risk:critical`

Outside the tool repos, a council runs only on `risk:critical` or a `council` label on the PR, which implementers, orchestrators or Dusk may add. High-risk diffs (sensitive paths) without the `council` label get a single Sol review and no council.

On council-routed PRs, a council verdict with no open blockers releases `risk:critical`. The reviewer escalates product calls with `needs-dusk`; see the [manual-hold rule](#approvability) above for holds Dusk applies himself (`special-hold` or `needs-dusk`), which release only when he removes them.

In the tool repos (`Dusk-Studio/mimir`, `Dusk-Studio/forseti`, `Dusk-Studio/dsp`), one steward review decides with no council, a PR gets at most two review rounds, and after the second round only wrong behavior, leaked secrets, broken safety rules or crashes block; other findings are non-blocking notes. After the cap, the steward re-checks only the open blockers on each new head and raises no new findings. That review applies the hold rules on this page.

## Hold evidence format

The reviewer service reads two fenced JSON blocks. Each block is fenced with its name as the info string, for example ` ```dawn-review-hold-proof `, and holds one JSON object.

### Proof records

A proof record goes in the output summary of a successful check run on the PR's head, or on a descendant of that head. The check run must come from GitHub Actions or the reviewer App, and it must start after the reviewer saw the head. Every record carries `kind` (one of `destructive-prod-migration`, `data-rewrite`, `credential-invalidation`, `published-client`), `role`, `headSha` (the held head) and `path` (the path the hold names).

| Role             | Kind                      | Extra fields                                                                                                                                       |
| ---------------- | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `backup`         | migration or data rewrite | `backupId`, `backupAt` (ISO time, after the head), `location`, `target`                                                                            |
| `restore`        | migration or data rewrite | `backupId` and `target` matching the backup, `clean: true`. The check run must start after `backupAt`.                                             |
| `credential`     | `credential-invalidation` | `verified: true`, plus `workflow` and `target` matching the repo policy. The check must be a run of that workflow, unchanged from the pinned base. |
| `support-window` | `published-client`        | `supportedUntil` (ISO time in the future). It goes in a file committed at the PR head, not in a check.                                             |

```dawn-review-hold-proof
{ "kind": "data-rewrite", "role": "backup", "headSha": "<40-char head>", "path": "packages/db/migrations/0031_backfill.sql",
  "backupId": "prod-2026-12-06T20:00Z", "backupAt": "2026-12-06T20:00:00Z", "location": "s3://backups/prod/…", "target": "prod" }
```

### Repo policy

Credential and published-client holds release only against a policy block in the repo's `.agents/review/approvability.md` at the PR's base. The block maps each held path to its hold kind:

```dawn-review-hold-policy
{
  "infra/auth/signing-key.ts": {
    "credential-invalidation": { "workflow": ".github/workflows/verify-signing-key.yml", "target": "prod-signing-key" }
  },
  "packages/client/src/index.ts": {
    "published-client": { "consumers": [
      { "repo": "dusk-studio/tessera", "path": "apps/admin/package.json", "dependency": "@dusk/client" }
    ] }
  }
}
```

A published-client hold releases when every listed consumer, in the same organization, has a merged PR after the held head that changes the resolved version of `dependency` in that `path` and its lockfile. A PR that only edits other manifest fields doesn't count. Alternatively, it releases on a committed `support-window` record. A repo without a policy entry for a held path can't auto-release that credential or published-client hold.
