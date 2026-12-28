---
name: conventions-testing
description: "Apply when writing or reviewing tests, fixtures, seed data, demos or marketing recordings."
---

# Testing Conventions

Apply when writing or reviewing tests.

## What to test

**Test when code has:** parsing/transformation logic, security
boundaries, business rules with arithmetic, state machines,
non-obvious edge cases, or CRUD paths with auth, tenancy,
validation, serialization, uploads/downloads, or other side
effects. **Skip:** shallow CRUD handlers with no meaningful
branching, library wrappers, layout components, constants.

## Core workflows

Apply these principles to regression tests generally. For changes affecting
saved work, access, money, external effects or a core journey, follow the
whole workflow even when one handler needs no isolated unit test.

1. **Start with the user's intent.** Name the operation, target, scope,
   actor and completion condition independently of the registry. Exercise
   discovery and execution with real permissions. If the requested scope
   is unavailable, require explicit refusal or handoff and zero broader
   effects. A validation error gives no evidence about access. [review]
2. **Verify the outcome independently.** Drive the real entry point. Read
   beyond the optimistic cache and compare identity, content, effect count
   and an unchanged neighbor. For a document, close, reopen and inspect
   the downloaded version. A toast or a request count alone proves too
   little. Distinguish queued work from delivery. [review]
3. **Exercise transitions.** Separate refusal before commit from a lost
   reply after commit. Verify recovery and safe exit. Switch targets or
   edit again while a write is pending. A late reply must never clear a
   newer draft or update another target. [review]
4. **Enforce the invariant.** Search sibling surfaces. Derive eligibility,
   types and schemas from one owner. Account for each decision-bearing
   input and intentional absence at every translation. Confine compatibility
   defaults to external or persisted boundaries. Use lint or CI where
   callers could bypass the owner. Skip redundant examples when structural
   coupling excludes the fault. [review]
5. **Prove detection.** Break meaning while preserving shape. Swap valid
   IDs, drop an instruction or widen scope. See the intended assertion fail,
   restore the fix and confirm the runner selected and passed the test on
   the first attempt. A skip or retry cannot supply this evidence. [review]

### Choose the smallest test that observes the consequence

| Risk                                        | Existing mechanism                                                                                    | What to observe                                                                    |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Valid inputs mapped to the wrong work       | Typed production adapter and distinct competing fixtures                                              | Final consumer receives exactly the intended values per target                     |
| Many input shapes                           | `assertProperty` from `@stll/property-testing`                                                        | Independent invariant or round trip over generated inputs                          |
| Timing or order                             | `deferred()` and `createTestClock()` from `@stll/test-kit`, Tear for histories (see the `tear` skill) | Hold a response, advance the operation, release it and check state after each step |
| Stored writes or contention                 | `changedRows` or the write verifier below, real Postgres for contention                               | Fresh read after each attempt, including audit and handoff counts                  |
| External effect                             | `withFakeServer()` from `@stll/test-kit` or the owning protocol fake                                  | Receiver commits, loses the reply and counts effects after retry                   |
| Browser lifecycle or distinct client wiring | Playwright through each distinct entry point                                                          | Reopen independently and compare saved bytes or state                              |

The test kit controls dependencies. The owning workflow defines success.
For a multi-step operation, also interrupt it after the first effect and
verify rollback or recovery. Identify the last real boundary reached.

Keep deterministic checks in PR CI and expensive journeys in the nightly
tier. For the web core suite, register the journey and required evidence in
`apps/web/e2e/core/workflows.ts`. Check the browser result on the candidate
containing the change.

- The core suite requires a single first-attempt pass with ordered evidence
  for each registered workflow. Each journey supplies its own assertions
  about the business outcome. [test: apps/web/e2e/unit/core-workflows.test.ts]

### Start an API database test from these shapes

The helpers are in `apps/api/src/tests/helpers/`. Extend them; do not write a
second one beside them.

- **A write, and what it left alone.** `changedRows(db, { act, neighbors })`
  runs the action and returns every row that differs afterwards, in every
  table. Compare `changes` with one `toEqual`; for a refusal, with `{}`.
  Bun's `toMatchObject` accepts any `Date`, `Map`, `Set`, `RegExp`,
  `ArrayBuffer` or `Error` for another one (oven-sh/bun#44405): compare those
  with `toEqual`, and wrap each object that may have other fields in
  `expect.objectContaining`; compare a `DOMException` with `toBe`, because
  `toEqual` ignores its name and message. Seed
  a neighbor that a missing condition would reach (another matter,
  organization or person) and pass its ID: an update or deletion fails when no
  neighbor has a row in that table. Use it for any handler that writes.
  `testWriteWorkflow` keeps its own `read`, which must include the neighbor.
  [test: apps/api/src/handlers/mcp-connectors/delete-connection.db.test.ts]
- **A failure, a write or a wait at one exact moment.**
  `actBeforeStatement(db, { matches, act })` runs `act` just before the first
  matching statement: reject to fail it, write to land what another session
  committed meanwhile. Assert `acted()`. For a commit that fails or whose
  answer is lost, use `withCommitFault`; for a process that ends right after
  its commit, `withLostCommitEffects`. Two sessions that wait on each other
  need Postgres and `withInterleaving`. Elsewhere, hold the injected step on
  `deferred()` and wait for it with `settledWithin()`. Never sleep.
  [test: apps/api/src/handlers/properties/file-type-policy.test.ts,
  apps/api/src/lib/case-law/maintenance-lane.db.test.ts]
- **The order of writes, commit and outside effects.** Build the handler's
  database on `createTransactionJournal().watch(db)`, call `note` where the
  effect's fake runs, and compare `history()` with one list. PGlite has one
  connection, so reading rows cannot show that an effect waited for the
  commit; its place in the list can. Use `lockOf` and `find` for reads and
  locks, which `history()` leaves out.
  [test: apps/api/src/handlers/entities/delete.db.test.ts]

### Preserve intent across boundaries

Two valid objects can describe different work. Trace the same operation,
target, scope and instructions through the workflow checks above. Use these
existing mechanisms where applicable. Each proves only the boundary it
observes.

- **Discovery.** Give each supported intent a realistic request without the
  tool name and a competing operation. For example, distinguish a review of
  one document from a matter-wide run. Check the registry for ambiguous
  intents and that the competing tools actually appear together.
  [test: apps/api/src/mcp/tool-routes.test.ts]
- **Reuse.** Vary one decision-bearing input at a time. An earlier review
  decision must stop applying when its instructions change, even if the
  new verdict and evidence look identical.
  [test: apps/api/src/lib/document-review/decision-carry-over.test.ts]
- **Dispatch.** Give two positions distinct instructions. Inspect the final
  request to ensure each set of instructions reached only its own target
  in both single and batch grading. Simulate the provider after request
  construction. Measure live model choices separately in evals.
  [test: apps/api/src/lib/document-review/review-grade.test.ts,
  apps/api/src/lib/workflow/verdict-engine.test.ts]

### Workflow evidence

Use `bun scripts/workflow-inventory.ts --report --details` to locate owners
and gaps across clients. A registration, file count or smoke visit alone
does not establish that the operation works. Report the observed outcome,
the mutation that failed, simulated boundaries and unrun checks. [review]

For every new write in the generated capability catalog and every existing
write whose handler file or access classification changes, add or keep
`apps/api/src/tests/workflows/<public-id>.test.ts` or the gated
`<public-id>.postgres.test.ts`. Import the handler directly as the default
from `@/api/handlers/…`. For destructive writes and IDs ending in `.update`,
require the Postgres workflow on creation, handler edits or access changes. Keep Postgres
coverage once enrolled. Register one unconditional top-level call.
Use `testWriteWorkflow` from `@/api/tests/helpers/write-workflow` for
ordinary fixtures. For shared PGlite data, use `testRlsWriteWorkflow`
from `@/api/tests/helpers/rls-write-workflow`. It acquires and releases
the fixture per suite and passes it after `verify`. For gated Postgres,
use `testPostgresWriteWorkflow` from the ordinary verifier module with
the literal gate `"STELLA_RUN_POSTGRES_TESTS"`. See
`apps/api/src/tests/workflows/contacts.update.postgres.test.ts`.
[check: bun scripts/workflow-evidence.ts]

When changing a TypeScript helper under `apps/api/src/lib` or
`apps/api/src/handlers`, trace the changed behavior to its callers. For each
changed helper imported directly at runtime by catalogued writes, CI requires
a registered workflow for at least one of those writes and rechecks every
existing caller registration. If any caller is an `.update` write, at least
one such update must have a Postgres workflow. Exercise the affected branch through the write
and verify the saved result independently. Review indirect callers and other
branches separately. A direct import alone cannot show which branch ran.
[test: scripts/workflow-evidence.test.ts]

Pass the supplied URL to the awaited Postgres fixture. Inside its callback,
await the verifier once with real handler contexts. Build expected state
from independent seeds and read storage afresh by identity. Returning the
fixture from the reader or stubbing the subject invalidates the check.
Include unchanged neighbors and relevant audit events. [review]

Use the scenario types in `apps/api/src/tests/helpers/write-workflow.ts`.
For generated IDs, see `billing-codes.create.postgres.test.ts`. For replay
with the same idempotency key and a fresh context, see
`expenses.create.postgres.test.ts`. A server failure only counts when
the refused call itself triggers the injected fault. A retry or setup
request consuming the fault cannot satisfy that check.
[test: apps/api/src/tests/helpers/write-workflow.test.ts,
apps/api/src/tests/workflows/billing-codes.create.postgres.test.ts,
apps/api/src/tests/workflows/expenses.create.postgres.test.ts]

For a shared limit, compete for the last slot through distinct entry
points. Observe the database lock wait, then verify both responses,
the exact committed set and audit counts. For an operation that needs a
parent, race a parent deletion against the child write. Exercise the
production transaction and validate the parent and available capacity
after locking the owning resource.
[test: apps/api/src/tests/workflows/clauses.create.postgres.test.ts,
apps/api/src/lib/document-processing-workspace-lock.postgres.test.ts]
When multiple clients or editors share an operation, test its common outcome
at the owner and each distinct path for constructing requests, choosing a
target or leaving safely. [review]

For external effects, inspect the receiver or durable handoff independently.
A queued handoff proves only enqueueing. Verify delivery separately at
the receiver when claiming it succeeded. [review]

## Prefer invariants over examples

When the input space is large (parsers, document transforms,
normalization, sorting/filtering, security boundaries,
Unicode-heavy logic), start by asking what must always be true,
then encode that as a property test, fuzzy test, or adversarial
regression test. Reach for ordinary example tests when they
communicate a business rule more clearly than a property.

**Good property/fuzz targets in Stella:** DOCX/OOXML roundtrips,
template/block-directive parsing, filename and header sanitization,
search/filter/sort helpers, tenant-scope enforcement, and error
normalization.

When correctness depends on a history of overlapping steps, drive the real code
with a Tear model (see the `tear` skill): an older save never clears a newer
edit, even when a retry races with a late reply. `collect` the rare state in
`check` and require it with `cover`. Keep the replay token of a confirmed
failure, and report the bounds and assumptions of a passing model. [review]

## Structure

Colocate `foo.test.ts` next to `foo.ts`. For frontend, default
to extracting logic into `foo.logic.ts` and test that in Bun.
Use Playwright for browser-only behavior: auth redirects, route
guards, uploads/downloads, keyboard/focus, drag/drop, and
viewer/editor flows. Structural invariant tests (auth
enforcement, branded types) live in
`apps/api/src/tests/security/`.

## Rules

Describe tests by behaviour, not by function name; prefer plain fakes over
mocking libraries for simple cases; and skip shallow examples that only raise
coverage when a stronger invariant test covers the same surface. Run tests
through the owning package script so preloads and setup survive:
`bun run test -- --bail -t "<name>"`.

- Use `bun:test` for unit, invariant, and integration tests;
  use Playwright for browser behavior. Do not add another test
  runner without a clear gap Bun and Playwright cannot cover. [review]
- Avoid hidden shared mutable state. Prefer per-test setup; use
  `beforeEach` only for deterministic reset, and use expensive
  shared fixtures only when explicit and isolated [review]
- After a removal or a refusal, try every way back in: a new sign-in, an
  old request or link, automatic joining. Assert the stored result of each.
  [test: apps/api/src/lib/db/sso-provisioning.db.test.ts]
- Test a list or limit at its maximum and at one above it, against the real
  query or constraint. In a list, make the loss of the last item visible.
  [test: apps/api/src/db/case-law-eu-replay-reasons.db.test.ts]
- When a way of signing in is removed or required, assert who can still get
  in and who no longer can. Do the same for the person who makes the change.
  [test: apps/api/src/lib/auth/sso.db.test.ts]
- For a generated secret or one-time value, assert that two calls differ. A
  constant also passes a check of length or format.
  [test: apps/api/src/lib/mcp-upstream/oauth.test.ts]
- Use snapshots only when the serialized output is itself a stable, reviewable
  contract, never in place of behavioral assertions. [review]
- Detector and backstop tests use production-shaped inputs the detector can
  actually match. Assert the fixture reaches or differs on the fault boundary
  before the protected outcome: check `expect(NFD(word)).not.toBe(NFC(word))`
  before asserting that both normalize alike. [review]
- Where a map declares paths or cases, assert the declared and exercised sets
  are equal in both directions. Pin fixture literals that stand in for producer
  output with `satisfies` against the producer's return type. [review]
- For systemic bugs, test the class: fixed points for replay, matrices for
  tenant isolation, properties for parsers/normalizers, state-machine
  transitions for lifecycle code, and round trips for serialization.
  [review]
- Pin or inject time, randomness, network, filesystem and database ownership;
  never rely on ambient machine state. [review]

## Invented data that reads as real

Fixtures, seeds, e2e data, screenshots, demos and marketing recordings use
invented data that a lawyer would take for a real file: plausible personal and
firm names for the jurisdiction, real-looking addresses, case numbers, data-box
and registry IDs in their real formats, and dated, signed, coherent documents.

Real public institutions (courts, ministries, registries, data-box authorities)
appear under their real names. Private people, firms and their identifiers are
always invented, never a real person's or company's. Before using a
checksum-valid identifier (company ID, VAT number, birth number), check the
public registry that it belongs to no one.

- Never use placeholder wording: "Example", "Sample", "Test", "Demo", "Foo",
  "Acme", "John Doe", "Lorem ipsum", "[COMPANY NAME]", or local equivalents
  such as "Vzorový", "Vzorová s.r.o." or "Jan Novák". The ratchet counts
  placeholder names in tests, fixtures, seeds, browser specs and marketing
  previews, and the count may only fall.
  [check: ratchet:placeholder-party-names]

## Mutation check

A test guarding behavior X is finished only once reverting X makes it fail.
Until you have seen it go red against the known-bad behavior, it may be
passing for an unrelated reason. When the test is the evidence for a fix,
say in the PR that you ran the mutation and what it broke.

For a recurring regression, keep the failing change in the mutation matrix.
The matrix runs on demand; pull request checks validate its targets but do
not run it, so run your own entry. Give the failing assertion a stable oracle ID. A compile
error, a timeout or an unrelated failure does not demonstrate detection.
Keep active entry IDs and oracle IDs when moving code or renaming tests.
Keep either the mutation text or the test title stable in each change.
Split simultaneous rewrites across PRs so one link remains reviewable.
Retire an entry with a reason only when removing its target. Check one
case with `bun apps/api/scripts/chat-mutation-matrix.ts --only <id>`.
[check: bun scripts/workflow-evidence.ts]

## Production-shaped boundaries

Tests that bypass the real HTTP, proxy, or plugin boundary can stay green while
production fails at that boundary.

- **Identifier round trips.** Mint IDs with the same generator as the
  issuer. Pass raw request data through the production schema before
  invoking a handler directly. Verify the stored reference still names
  the seeded object. A branded fixture alone can bypass wire validation.
  [test: apps/api/src/lib/safe-id-boundaries.test.ts,
  apps/api/src/tests/workflows/tasks.create.postgres.test.ts]
- **Stored receipts.** When a handler declares replay, provide a fresh
  request factory and `replay: "stored-response"`. The verifier supplies
  a stable idempotency key unless the fixture sets one. Check the original
  receipt and independently count persisted effects after both calls.
  [test: apps/api/src/tests/helpers/write-workflow.test.ts]
- **Proxy and origin parity:** Do not add dev-only or E2E-only reverse-proxy
  routes that production edges do not serve. Assert that redirects and browser
  navigations stay on paths the production origin actually routes.
  [test: apps/web/vite.config.test.ts]
- **Mounted route and plugin wiring:** When correctness or security depends on
  route registration, middleware (`bodyMode`, payload size caps, rate limits),
  or plugin hook ordering and path matchers, test through the mounted route or
  configured framework instance (not only the inner helper) and exercise the
  refusal branch. Do not maintain test-only copies of production request or
  principal builders; call the production resolver.
  [test: apps/api/src/lib/auth.test.ts]
- **Complete auth and handoff journeys:** Browser specs for sign-in, OAuth, and
  session handoffs must cross the real session-creation step and assert the
  post-login continuation, not stop at the initial redirect or mock the auth
  endpoint with `page.route`.
  [test: apps/web/e2e/specs/oauth-ui-redirect.spec.ts]

## Cross-runtime contracts

Where one rule lives in two runtimes at once (JavaScript, Postgres, the search
engine), parity is proven only by DERIVING the other side's rules executably:
query the live extension for its token output, render the SQL the query layer
emits and assert on that, read the analyzer's configuration tuple.

A hand-maintained list mirroring the other side's behavior is not evidence of
parity. It is the drift, written down: it agrees with the other runtime exactly
until that runtime changes, and nothing fails when it does.

## Projection census

Any "marked done" flag that mirrors state in an external system (search index,
object store, queue) ships with a reconciler that compares both sides and
reports the difference. Acceptance by the remote system is not durability, so
the flag alone can never prove the projection landed. The reconciler is part of
the feature, not follow-up work.

## Property failure discipline

Use `assertProperty(id, property, params?)` from `@stll/property-testing` for
new properties; give it an explicit stable id matching the test title so the
printed `bun test -t` command selects the property. Keep arbitraries beside the
code under test.

For seeds, failures and pinning, follow "Property Failure Discipline" in
`AGENTS.md`. Pin the counterexample path with the seed, and report sensitive
counterexamples privately.
