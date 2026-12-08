# Test artifacts

`@dusk/test-artifacts` owns the product's `mimir.json`, the report folder each test run writes under `.reports/`, and the payloads clients push to Mimir. The [reporters](../test-reporters/README.md) write reports through this package. Add it as a `workspace:*` development dependency where product code reads, writes or pushes artifacts directly.

## `mimir.json`

Put `mimir.json` at the product root. The reporters find it by walking up from the runner's root directory, unless the reporter's `projectRoot` option names the folder.

```json
{
    "$schema": "./packages/dusk-shared/packages/test-artifacts/mimir.schema.json",
    "project": "example",
    "name": "Example",
    "groups": [
        { "name": "logic-unit", "kind": "unit" },
        { "name": "logic-db", "kind": "db" },
        { "name": "journeys", "kind": "browser" }
    ],
    "modules": [
        { "id": "billing", "name": "Billing", "globs": ["tests/**/billing-*"] },
        { "id": "account", "name": "Account", "globs": ["tests/**/account-*"] }
    ]
}
```

- `project` and `name` are nonempty strings.
- `groups` lists at least one test command. Each has a unique `name` and a `kind` of `unit`, `db` or `browser`. Vitest reports into `unit` and `db` groups, Playwright into `browser` groups.
- `modules` is required and may be empty. Each module has a unique `id` matching `^[a-z0-9][a-z0-9-]*$`, a `name` and at least one file glob. The id `other` is reserved: a test file no module matches belongs to `other`. The first matching module wins, so order modules from most specific to broadest.
- Unknown fields fail. `$schema` is optional and only helps the editor.

Name modules after product areas a user recognizes, and keep `other` small.

`mimirConfig` is the Effect Schema codec. Decode with `Schema.decodeUnknownSync(Schema.fromJsonString(mimirConfig), { onExcessProperty: "error" })`. After editing the codec, regenerate the JSON Schema with `pnpm --filter @dusk/test-artifacts generate:schema`.

## The report folder

Each run writes `.reports/<id>/`. Add `.reports/` to the product's `.gitignore`.

| File           | Contents                                                                                    |
| -------------- | ------------------------------------------------------------------------------------------- |
| `report.json`  | Run metadata and totals. Rewritten whole on each change, so a reader never sees half of it. |
| `cases.jsonl`  | One test attempt per line, appended as attempts finish                                      |
| `attachments/` | Screenshots, traces, clips and coverage summaries, under generated names                    |
| `.lock`        | The writer's pid while the run is open                                                      |

The id is `<yyyymmdd>-<hhmmss>-<kind>-<4 random chars>`, in UTC. The kind is `unit`, `db`, `browser`, or `recording` for a browser run with `DUSK_RECORD=1`.

`report.json` holds:

- `project` and `projectName` come from `project` and `name` in `mimir.json`.
- `id`, optional `note`, `startedAt` and `endedAt` (null while running).
- `status`: `running`, `passed`, `failed` or `interrupted`. A run fails when any case failed or any run-level error was recorded.
- `source`: Git `sha`, `branch`, `dirty`, commit `subject` and `author`, and `pr` when `GITHUB_REF` names a pull request. `dirty` ignores `.reports/`.
- `scope`: the report `kind`, selected `groups` and `files`, and the full `command`.
- `planned` when the runner knows the count at start, `modules` as they were at start, run-level `errors`, coverage `attachments`, and `totals` of `passed`, `failed`, `flaky` and `skipped`.

Each line of `cases.jsonl` is one attempt: `key`, `title` (describe path then test name), `file`, `module`, `attempt` (from 1), `outcome` (`passed`, `failed` or `skipped`), `durationMs`, optional `error` (`message`, `stack`, `location`), and `attachments`. Journey attempts add `actors` and `steps`, where each step has `actor`, `title`, `startedAt`, `durationMs` and `outcome`.

An attachment is a `screenshot` or `trace` with an optional `actor`, or a `clip` with an `actor` and its `startedAt`. Paths start with `attachments/`.

## Read a report

```ts
import { readReport } from "@dusk/test-artifacts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";

const { report, cases } = await Effect.runPromise(
    readReport(".reports/20261201-101500-unit-a1b2").pipe(
        Effect.provide(NodeServices.layer),
    ),
);
```

`readReport(dir)` folds attempts into cases. A case keeps its last attempt and lists the earlier ones in `attempts`. A case that passed after a failed attempt reads as `flaky`. While a run is `running`, `readReport` checks the writer's pid. If the writer is gone, the report reads as `interrupted`. The reader skips a partial last line left by a crash mid-append.

`readReport` fails with `ReportReadError`, whose message names the file and the problem: unreadable or invalid `report.json`, an invalid pid in `.lock`, or an invalid line in `cases.jsonl`.

## Write a report

The reporters cover Vitest and Playwright. Use `openReport` only for a runner they do not cover.

```ts
const writer =
    yield *
    openReport({
        root: projectRoot,
        project: "example",
        projectName: "Example",
        modules: [],
        kind: "unit",
        groups: ["logic-unit"],
        files: ["src/amount.test.ts"],
        command: "pnpm test:unit",
    });
yield *
    writer.append({
        key: "src/amount.test.ts > adds",
        title: ["adds"],
        file: "src/amount.test.ts",
        module: "other",
        attempt: 1,
        outcome: "passed",
        durationMs: 3,
        attachments: [],
    });
yield * writer.close();
```

The writer has `append(attempt)`, `attach({ kind, source } | { kind, body, extension })` which returns the attachment path, `error(error)` for a run-level failure, and `close({ interrupted? })`. A call after `close` fails. `openReport` needs `FileSystem` and `Path` and fails with `ReportWriteError` when Git, the filesystem or validation fails.

## Push reports and Sindri results

`pushReport(destination, { directory, ci?, follow?, onSnapshot? })` reads and pushes the chosen report directory. Provide `NodeServices.layer` at a Node entry point, as in the `readReport` example. The client escapes NUL as `\0` and replaces lone surrogates in case titles before submitting. The client returns the final `PushSnapshot` with `status`, `caseCount`, `link` and `pendingAttachments` after all attachments are stored. With `follow: true`, it reads another snapshot every three seconds while the report says `running`. The client calls the optional `onSnapshot(snapshot)` after it handles that snapshot's attachments. Each pending entry has a `path` and a `message`. If any attachments remain pending, the client emits the snapshot and fails with a `PushError` naming the pending count, paths and failed stages. A new invocation can submit the same report to recover the attachments Mimir still lists as pending.

`pushSindriResults(destination, input)` takes the fields of `SindriResultsPush` apart from `contract`. Pass the parsed `--json-file` document as `input.results`. The client validates it and returns an Effect that succeeds with no value. Generate a UUID for each Sindri invocation and keep it with the original result. Reuse that `submissionId` when retrying, including from another process. Mimir can deduplicate retransmissions by project and submission ID. Mimir resolves jobs from GitHub metadata.

Both operations take `destination = { url, apiKey }`. Pass an HTTP(S) base URL without credentials or query and fragment markers, including empty `?` and `#` markers. Callers choose what to send and own progress messages and exit status. Transport and payload failures use `PushError`, which carries Mimir's error message and HTTP status when available. `pushReport` can also fail while opening or reading the report. CI catches these failures to report them and fails the submission job if any result remains unsubmitted.

### Wire contract 1

The top-level `contract` is the integer `1`. It is independent of `report.schemaVersion`, which versions the on-disk report. Changes to the push contract are additive. On the server, parse the JSON once and inspect `contract` with `pushEnvelope` before decoding the full payload. Use Effect Schema's default excess-property handling for the probe so it accepts an envelope with unrelated fields. Treat a legacy report with no `contract` as below the minimum. Reject a version below the supported minimum with `{ "error": "Update the DSP pin" }`.

| Endpoint                               | JSON request                                                                                             | Success                                                                       |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `POST /api/reports`                    | `{ contract, report, cases, ci? }` from `reportPush`                                                     | `{ attachments: [{ id, path, contentType, url }] }` from `reportPushResponse` |
| `POST /api/reports/attachments/stored` | `{ id }` from `attachmentStored`                                                                         | 204                                                                           |
| `POST /api/sindri-results`             | `{ contract, submissionId, project, name, sha, branch, modules, results, ci? }` from `sindriResultsPush` | 204                                                                           |

Report pushes use the existing report and folded case schemas. Within a report, case keys must be unique. For Sindri, `project`, `name` and `modules` come from `mimir.json`, including each module's `globs`. `sha` and `branch` describe the checkout. `results` is either the Sindri document with `diagnostics`, `commandViolations`, `toolFailures`, `exceptionCount` and `checks`, or its document with an `error` object. See [Sindri output](../sindri/README.md#output-and-exit-codes) for the contents.

A keyed Sindri document adds `checkRuns: [{ checkKey, name }]` and a `checkKey` on each diagnostic, command violation and tool failure. The inventory includes passing checks. Keys are nonempty and unique in the inventory, and each record must reference a key with its display label (`tool` or `name`). Join records by the opaque key. Use `(project, submissionId, checkKey)` to deduplicate retransmissions and `(project, jobId, checkKey)` to identify a check linked to a job.

Each `checkRuns` entry accepts optional `startedAt` and `finishedAt` UTC ISO 8601 strings. A missing or null field means that timestamp is unknown. A retry sends the same timestamps with the original result and submission ID.

The contract 1 schema still accepts older documents without keys. A consumer that reads them may match a finding by label when exactly one entry in `checks` has that label. Treat findings with ambiguous or missing matches as unattributed and preserve the original result, or reject the legacy result with an instruction to update the DSP pin. Duplicate names give no reliable way to recover which command produced a finding. Keep any identity derived from a legacy label separate from producer keys.

Omit `ci` for local work. For a CI push, `ciPushMetadata` takes these fields:

- `repository` is the ASCII `owner/name` from `GITHUB_REPOSITORY`, matching `^[a-zA-Z0-9-]+/[a-zA-Z0-9._-]+$`. The client preserves its case on the wire. Mimir validates the value and then lowercases it for lookup and storage.
- `runId` and `attempt` are positive safe JSON integers from `GITHUB_RUN_ID` and `GITHUB_RUN_ATTEMPT`.
- `jobId` is the positive safe JSON integer from `${{ job.check_run_id }}` when available. Otherwise pass `runnerName` from `RUNNER_NAME`. `jobId` takes precedence when both fields are present.
- `dspPin` is the optional commit SHA of the DSP pin.

The client sends `x-api-key` on Mimir POSTs. For each requested attachment, it checks that the real file is inside the report's `attachments/` directory, sends a signed PUT with the provided `contentType` and then confirms with Mimir using `id`. The PUT carries no Mimir key. Requests reject redirects. The client runs at most four attachment PUT → stored pairs concurrently. Each Mimir request has a 30-second deadline; each storage PUT has a 60-second deadline. Deadlines include reading the response body. An operation retries HTTP 429, HTTP 5xx and network reachability failures twice, after one and two seconds. Timeouts and other errors fail that operation without retry. A confirmation retry never repeats the PUT, and attachment retries never repeat the report POST. There is no deadline or retry around the whole push. An unresolved attachment failure leaves that attachment pending; the client finishes the remaining files before failing the push.
