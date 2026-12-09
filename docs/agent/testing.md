# Testing and evidence

## Heavy local checks

Wrap local test, typecheck and build runs with `pnpm exec dsp-heavy <cmd> [args…]`,
for example `pnpm exec dsp-heavy pnpm test:unit`. `@dusk/sindri` ships the bin.
Leaf scripts can be wrapped too; Sindri's Knip check resolves the wrapped binary.
Turbo callers must include `DSP_HEAVY_ACTIVE`, `DSP_HEAVY_SLOTS` and `XDG_CACHE_HOME`
in `turbo.json`'s `globalPassThroughEnv`; strict env mode otherwise strips the
inherited slot and cache settings, so wrapped leaves can deadlock behind their parent.
`sindri quality` takes a slot automatically; children reuse an inherited slot.
Full suites belong in CI.

Jobs share three slots per host user under `${XDG_CACHE_HOME:-~/.cache}/dsp-heavy/slot-<i>`.
Keep the same cache directory and `DSP_HEAVY_SLOTS` across worktrees. Set
`DSP_HEAVY_SLOTS` to a positive integer to change the cap, or `0` for unlimited.
With `CI=true`, unset or empty means unlimited; an explicit positive count still
limits CI. Slots use Linux `flock` and Bash >=5.1. A waiting job reports holders
once, then blocks without polling. Slot files hold best-effort PID and command
info, not ownership. The wrapper alone holds the lock descriptor, forwards signals,
waits for the command and returns its exit status. The command and its descendants
never inherit the lock. The slot frees when the command exits or the wrapper dies.

## What to test

The [test-signal check](checks/test-signal.md) applies this section to added or expanded tests.

- Name the behavior and a plausible edit that would break it, because a test of types, static copy or a mock's plumbing can pass while the behavior fails.
- Run a focused test for new or changed backend behavior, because a code walk cannot prove the outcome through the owning interface.
- Extend an existing case, assertion or table when it can express the failure, because another test entry repeats setup. Use the lowest layer that can fail on the regression, because repeating the same rule in wrappers adds little signal.
- Use pure tests for calculations and transition rules, a real database for constraints and transactions, and a real browser when user-visible behavior needs browser input, layout or a real session, because each boundary exposes failures the layer below cannot see.
- For a logic, data or protocol bug, see the focused test fail before the fix, because a green run alone cannot show the test detects the regression. Use before and after captures for a purely visual change, because the changed appearance is the evidence.
- Ask for a missing test only when you can name the setup, action and assertion that would catch a plausible regression, because a coverage count cannot specify the behavior. The general review owns that request.

### What to cut

For each test, ask what breaks for a user when it goes red, and whether another test would already catch it. If nothing new breaks, delete it.

- Cut a test that re-proves what other tests already exercise. "User is logged in", "page opens" and "reload works" go, because most journeys sign in and navigate before they do anything else.
- Keep a test that looks mundane when its failure means something no other test catches. "A tenant can't open the landlord dashboard" is a permission rule, not a login check.
- Put a layout guard, such as a horizontal-overflow check, in one responsive test per key page or in an assertion helper, not in a step of every journey.
- Rename a valuable journey's steps when they name mechanics. Don't delete the journey.
- Before cutting or trimming a test because another test covers its case, break the product code the way the cut test guards and show the cited test fails, because the cited test may only check a nearby mismatch. If it doesn't fail, keep the test.

## Attach visual proof to a PR

When a change needs captures, upload them to Mimir so Forseti reviews the same images
that the PR links. Use PNG, JPEG or WebP, up to 5 MiB each and 8 images per round.

1. Push and open the PR as a draft, because Mimir refuses artifacts until it has the PR's metadata.
2. Capture at the pushed head with a clean tracked tree, because the CLI binds artifacts to a
   commit and refuses tracked changes or a head no remote branch contains. Untracked captures are allowed.
3. Upload the captures from that checkout:

    ```sh
    mimir artifacts add <files…> --pr <n> [--label <text>] [--paths '<glob>'…] [--note <text>]
    ```

    Labels default to file stems; `--label` requires one file. Quote repository-relative path
    globs so the shell does not expand them. Omit `--paths` to cover every file.
    Use `--note` for capture context such as device, viewport and font scale.

4. Put the printed artifacts page URL under a Proof heading in the PR body, with one line per
   image describing what it shows, then mark the PR ready so review has its evidence.
5. Re-capture and upload at the new head when a later push touches the proof's paths,
   because Forseti treats that proof as stale. If Forseti already reviewed that head,
   add `re-review` after uploading, because a proof upload alone does not start a round.

## Exercise the owner

- Run real logic through its exported interface and fake the external edge, because mocking the owner can let its rule fail without breaking the test. For transport-only proof, substitute the operation and exercise the framework boundary that owns parsing, auth wiring or error mapping.
- Assert the return and the affected consumer's read when a later read matters, because returning success can leave the projection wrong. Inspect rows when persistence itself is the contract, because a return value cannot prove rollback, history or deduplication.
- Wait for an observable event, worker drain or controlled clock advance, because a wall-clock delay can pass on one machine and flake on another. Use fixed timestamps and IDs when exact values matter so unrelated test order cannot change the result.
    - Time the app reads comes from `TestClock`, the deterministic clock, or fake timers, never a real sleep.
    - For time Postgres reads, such as `now()` or lease and expiry columns, backdate the row after taking the lock.
    - Keep a real wait only when elapsed time is the behavior under test, with a comment saying why.
    - A bounded poll on an observable event is fine.

See the [Effect harness](../../packages/test-effect/README.md), [database harness](../../packages/test-db/README.md) and [property tests](../../packages/test-property/README.md) for wiring.

## Prove refusals

- Probe a changed protected path at the lowest integration boundary that enforces it. Start with a fresh request and supply only the credentials the case needs, because ambient cookies or headers can change which actor the server sees. Assert the refusal and absence of unauthorized data or writes, because an error can arrive after the side effect. [Boundary probes](../../packages/test-property/README.md#boundary-probes) and [fresh requests](../../packages/test-browser/README.md#credential-free-requests).

## Prove the handoff

- In a browser journey, assert what the receiving actor can see or do after the handoff, because the sender's success cannot prove visibility or permission on the receiving side. State which workers and providers the fixture replaces, because the run only proves the boundaries it exercised.
- Write each journey step title as a sentence describing what the person does, such as "Seller proposes a date inside the current rent period", because reports show step titles to readers who do not read code. Never name the mechanic, such as "Goto seller" or "Accept As".
- Act like a user: visible controls and normal navigation, not `page.evaluate` scrolling, `force: true` or deep-URL jumps mid-journey, because a shortcut skips the path the user takes.
- End each step on an asserted visible state, because a successful response or navigation can leave a blank or stale frame. Report the proof and any unverified paths in the PR so review can distinguish observed behavior from a traced path. [Journeys](../../packages/test-reporters/README.md#journeys).
