# Browser test primitives

`@dusk/test-browser` is a set of small helpers a product's browser and integration tests compose. It has no Playwright config, worker setup or sign-in fixture: the product owns its Playwright config, app processes, seeds and session minting.

Add it as a `workspace:*` development dependency. Install `@playwright/test` for `/request` and `/remotes`, and `@sveltejs/kit` for `/sveltekit` and `/remotes`. Both are optional peers, so `/fakes`, `/cookies` and `/totp` need neither.

| Entry point                    | What it is                                                            |
| ------------------------------ | --------------------------------------------------------------------- |
| `@dusk/test-browser/request`   | Credential-free Playwright requests and fetch                         |
| `@dusk/test-browser/cookies`   | Better Auth cookie normalization into Playwright cookies, server-safe |
| `@dusk/test-browser/totp`      | TOTP codes from an `otpauth://` URI                                   |
| `@dusk/test-browser/fakes`     | Local S3 object storage and a scripted HTTP stub                      |
| `@dusk/test-browser/sveltekit` | Test-route guard and an in-memory SvelteKit cookie jar                |
| `@dusk/test-browser/remotes`   | Intercept or invoke SvelteKit remote functions                        |
| `@dusk/test-browser/scenarios` | Read scenario reports and build a base/head comparison                |

## Credential-free requests

```ts
import { createFreshFetch, withFreshRequest } from "@dusk/test-browser/request";
```

`withFreshRequest({ baseURL }, use)` opens a Playwright request context for one Effect and disposes it when the Effect ends, fails or is interrupted. The context starts with no cookies, extra headers, HTTP credentials, client certificates or proxy, and does not follow redirects. Supply each case's credentials on its own request.

`createFreshFetch({ baseURL })` returns `(path, init?) => Effect<Response, FreshRequestError>` over native fetch with `credentials: "omit"` and `redirect: "manual"`.

Both reject a URL with embedded credentials with `FreshRequestError`. See [boundary probes](../test-property/README.md#boundary-probes) for their main use.

## Cookies and TOTP

`normalizeBetterAuthCookies(raw, baseURL, now?)` turns Set-Cookie strings, Better Auth cookie records or a map of records into Playwright's `BrowserSessionCookie[]` for `context.addCookies`. It keeps path, domain, HttpOnly, Secure and SameSite, and gives Max-Age precedence over Expires. Pass the whole `headers.getSetCookie()` array; a bare string is not accepted. Empty or malformed input throws. `/cookies` imports no Playwright code, so a product's session route can use it.

`totpCodeFromUri(uri, { now?, offsetSteps? })` yields the RFC 6238 code for an `otpauth://totp/...` URI at the Effect clock's time, or `now` in Unix milliseconds. `offsetSteps` picks an adjacent window. An invalid URI fails with `TotpError`.

## HTTP fakes

```ts
import {
    createStubControl,
    startHttpStub,
    startObjectStorage,
} from "@dusk/test-browser/fakes";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";

const program = Effect.gen(function* () {
    const storage = yield* startObjectStorage();
    const stub = yield* startHttpStub();
    // Point the product's S3 client at storage.url with path-style URLs,
    // and its provider client at stub.url.
    yield* stub.queue([
        {
            method: "POST",
            path: "/requests",
            status: 202,
            body: { accepted: true },
        },
    ]);
    yield* runProductOperation();
    return yield* stub.requests();
});

await Effect.runPromise(
    Effect.scoped(program).pipe(Effect.provide(NodeServices.layer)),
);
```

Both servers bind to `127.0.0.1` on an ephemeral port unless you pass `{ port }`, expose `url`, answer `GET /health`, and close with their scope.

**Object storage** is an in-memory, path-style S3 at `/bucket/key`. Buckets exist on demand. It supports PUT, CopyObject (`x-amz-copy-source`, with `COPY` or `REPLACE` metadata), GET with one byte range, HEAD, DELETE and ListObjectsV2 with prefix, delimiter, max-keys, start-after and continuation tokens. It keeps bytes, content type, `x-amz-meta-*` metadata and ETag. Presigned query parameters are accepted without checking signatures. It has no multipart uploads, versions, ACLs or conditional requests. Request bodies cap at 8 MiB by default; `maxBodyBytes` raises that up to 64 MiB. Storage caps at 64 MiB and 10,000 objects. `storage.reset()` clears every object.

**The HTTP stub** replies from a queue of scripted responses:

- `queue(scripts)` appends `StubResponse`s: `method`, exact `path` without query, and optional `status`, `headers`, JSON `body`, base64 `binary`, `times`, `hold` and `disconnect`. Each matching request consumes one script in order.
- A request with no matching script goes to `respond` when you pass one to `startHttpStub`, else gets 501. `respond(request)` returns an Effect of `{ status, headers?, body? }` or `{ disconnect: true }`. A `Uint8Array` body is sent as bytes; other bodies are JSON.
- `requests()` returns the log: `method`, `path` with query, lowercase `headers` and the exact `body` bytes.
- A script with `hold: "<name>"` waits until `release(name)`, which returns how many responses it released. `holdTimeoutMs` (default 60,000) disconnects a hold that is never released.
- `reset()` clears the queue and the log and drops held responses.
- `startHttpStub({ tls: { key, cert } })` serves HTTPS.

`createStubControl(url)` drives a stub over HTTP from another process, with the same `queue`, `requests`, `reset` and `release` methods. It fails with `StubControlError`. Starting a fake fails with a tagged `FakeListenError`, `StorageFakeError` or `StubConfigurationError`; match these by `_tag`, since only `StubControlError` is exported.

## SvelteKit server helpers

Call the guard at the top of every test-only route, before reading the body or touching state:

```ts
import { guardTestRoute } from "@dusk/test-browser/sveltekit";
import type { RequestHandler } from "@sveltejs/kit";

export const POST: RequestHandler = async (event) => {
    await runtime.runPromise(
        guardTestRoute(event, {
            testMode: settings.isTest,
            secret: settings.testRouteSecret,
        }),
    );
    return mintTestSession(event);
};
```

The guard passes only when `testMode` is true, `getClientAddress()` is a loopback address, and the `x-test-secret` header matches `secret`. `header` changes the header name. Every other case fails with SvelteKit's 404. The guard ignores forwarded headers, so the adapter must report the real client address.

`createCookieJar(initial?)` returns SvelteKit `Cookies` for server tests, with get, getAll, set, delete and serialize.

## SvelteKit remote functions

`@dusk/test-browser/remotes` targets SvelteKit 2.70.3's remote-function protocol and checks the installed version before use.

```ts
import {
    interceptRemote,
    invokeRemote,
    remote,
} from "@dusk/test-browser/remotes";
import { Schema } from "effect";

const balance = remote("query", "src/lib/accounts.remote.ts", "balance", {
    input: Schema.Struct({ account: Schema.String }),
    output: Schema.Struct({ cents: Schema.BigInt }),
});
```

`remote(kind, module, name, { input, output })` describes a remote. `kind` is `query`, `command`, `form`, `query.batch` or `prerender`. `module` is the POSIX path from the app root, ending in `.remote.ts` or `.remote.js`; any other path or a non-identifier export name throws.

`interceptRemote(pageOrContext, remote, { baseURL, fault? })` routes browser calls to that remote for the current scope, such as a journey. `observed.calls` records each decoded input, its call number and the delivered response. `fault` is one fault or a function of the call:

| Fault                 | Behavior                                                                                         |
| --------------------- | ------------------------------------------------------------------------------------------------ |
| `continue`            | Forward to the app. Any fault can add `delayMs`.                                                 |
| `http`                | Return an HTTP 400 to 599 without forwarding                                                     |
| `abort`               | Drop the request without forwarding                                                              |
| `result` / `error`    | Return a canned Kit result or error without forwarding                                           |
| `http-after-response` | Forward, then replace the reply with an HTTP 400 to 599                                          |
| `lost-response`       | Forward, then drop the reply                                                                     |
| `hold`                | Forward, then wait for `until(call)` before delivering (default timeout 5,000 ms, then HTTP 504) |
| `transform`           | Forward, then replace the decoded result with `transform(result, call)`                          |

`invokeRemote(remote, input, { baseURL, actor? })` calls the remote directly, as the actor's session or as a fresh anonymous request. Interception does not see SSR calls, Kit's cached results or direct invocations. Pass `endpoint` for a custom Kit base path and `transport` for custom wire types.

A schema mismatch fails with `RemotePayloadError` (`direction: "input"` or `"output"`). A malformed Kit reply fails with `RemoteProtocolError`. A Playwright failure fails with `PlaywrightError`.

## Prove a scenario

Give the product a `scenarios:prove` script. The product owns app startup, target selection, credentials and teardown. For example, with a product runner at `scripts/run-scenario.ts`:

```json
{
    "scripts": {
        "scenarios:prove": "dsp-prove-scenario --setup 'git submodule update --init --recursive && pnpm install --frozen-lockfile' --run 'bun scripts/run-scenario.ts'"
    }
}
```

```sh
pnpm run scenarios:prove --base origin/main scenarios/cart.e2e.ts
```

Commit the scenario first. `dsp-prove-scenario` creates two detached Git worktrees at `--base` and `--head` (default `HEAD`). It runs the optional setup command in each tree, then runs the same command twice from the head tree. Only use trusted commits and commands. Both commands run in Bash with the caller's environment. The runner receives three absolute paths:

| Variable               | Meaning                                                      |
| ---------------------- | ------------------------------------------------------------ |
| `DSP_SCENARIO_FILE`    | Committed scenario file from head on both runs               |
| `DSP_SCENARIO_APP_DIR` | App to launch, first base and then head                      |
| `DSP_SCENARIO_OUTPUT`  | Fresh directory for this side's `report.json` and `results/` |

Seed state through real APIs or CLIs. Swap only external I/O for [recorded replay](../test-effect/README.md#replay-an-external-service) and disable paid providers. Run exactly one test against the app in `DSP_SCENARIO_APP_DIR`. Write the e2e report below or adapt your runner's report to that shape. Exit 1 for an assertion failure and 0 for a pass. A pass has `status: "passed"` and no `error`. Steps and artifacts may be empty. Use `kind: "video"` for WebM recordings. Paths are relative to `results/`.

```json
{
    "run": {
        "results": [
            {
                "titlePath": ["Cart", "Add items"],
                "attempts": [
                    {
                        "status": "failed",
                        "steps": [
                            {
                                "api": "expect",
                                "label": "Cart total",
                                "status": "failed"
                            }
                        ],
                        "error": {
                            "code": "ASSERTION_FAILED",
                            "message": "Expected 9, received 6"
                        },
                        "artifacts": [
                            { "kind": "screenshot", "path": "001-cart-total.png" }
                        ]
                    }
                ]
            }
        ]
    }
}
```

Each segment of the original `titlePath` must match across both runs. The proof displays a redacted title and omits the raw path. Unselected tests have no attempts and are ignored. A second attempt invalidates the run. Set retries to zero. The first side that cannot run determines the error code.

| Exit | Meaning                                                                                                          |
| ---- | ---------------------------------------------------------------------------------------------------------------- |
| 0    | The same test failed with `ASSERTION_FAILED` on base and passed on head                                          |
| 1    | It passed on base or still failed on head                                                                        |
| 2    | Setup failed, the report was missing or malformed, the test skipped, or the run did not execute exactly one test |
| 3    | A locator or harness failed, the runner contradicted the report, or the selected titles differed                 |

Each run creates a fresh directory under `--output` (default `.artifacts/scenarios`). The CLI prints `proof.json` to stdout, including the directory, commit IDs, verdict, steps, screenshot paths and video paths. `proof.md` pairs screenshots by filename label, ignoring numeric prefixes and matching repeats in order. It also links recordings for each side. The proof redacts `token=` values. Keep raw reports, runner output and recordings private until reviewed.

For an existing runner, import `readSide(sha, resultsDir, report, runnerExit)` and `buildProof(base, head, link?)` from `@dusk/test-browser/scenarios`. The optional `link(path)` maps a capture path to its Markdown URL.
