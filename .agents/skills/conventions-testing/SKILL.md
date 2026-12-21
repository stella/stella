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

1. **Name the owner.** Trace entry points to the code that owns the operation,
   its target and its completion. Test tenant isolation and ownership at the
   highest meaningful layer. Define when leaving is safe and which session
   may acknowledge a write. Exercise discovery and execution with the
   actual permissions. When a requested scope is unavailable, verify an
   explicit refusal or handoff and zero broader effects. Start with a
   user intent independent of the registry to catch missing capabilities.
   A late reply must never clear a newer draft or
   update another target. [review]
2. **Verify the outcome independently.** Drive the real entry point. Assert
   observable behavior without copying the implementation. A toast, a
   request count or the absence of an exception alone proves too little.
   For persistence, read past the optimistic cache and compare content,
   identity and the expected number of effects. For example, edit a document,
   close it, reopen it and inspect the downloaded version. State which
   external boundaries were simulated. [review]
3. **Exercise transitions.** Choose the relevant failure windows. Hold a
   write open, switch context, refuse it, retry or complete responses out
   of order. Distinguish rejection from a lost reply after commit. Verify
   what survived, what stayed unchanged and the next action after recovery.
   Control timing with deferred responses or an injected clock. [review]
4. **Enforce the invariant.** Every fix needs a durable guard. Search sibling
   surfaces for the same assumption. Prefer a shared owner, types, derivation
   or schemas that exclude the invalid state. Enforce bypassable boundaries
   with lint or CI. Derive field eligibility and schemas from one owner.
   Require new translations to account for each decision-bearing input,
   including intentional absence. Confine compatibility defaults to the
   external or persisted boundary. Test remaining behavior across relevant entry points.
   Skip dedicated examples for typos or stale literals when structural
   coupling already excludes them. [review]
5. **Prove detection.** Follow the mutation check below. Observe failure at
   the intended assertion against the known-bad behavior and success after
   restoring the fix. Try preserving shape while breaking meaning. Swap
   valid IDs, drop an instruction or widen scope. Verify the runner selects the test. A skip, zero
   matches or a retry that hides the first failure gives no evidence of
   reliability. [review]

Keep deterministic checks in PR CI and expensive journeys in the nightly
tier. For the web core suite, register the journey and required evidence in
`apps/web/e2e/core/workflows.ts`. Check the browser result on the candidate
containing the change.

- The core suite requires a single first-attempt pass with ordered evidence
  for each registered workflow. Each journey supplies its own assertions
  about the business outcome. [test: apps/web/e2e/unit/core-workflows.test.ts]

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
does not establish that the operation works. For every new workflow, record
the surface, owning operation, independent outcome, refusal and recovery,
and the exact negative control and runner result in the change description.
Report unrun checks and simulated boundaries explicitly. [review]

For every new write in the generated capability catalog and every existing
write whose handler file or access classification changes, add or keep
`apps/api/src/tests/workflows/<public-id>.test.ts` or the gated
`<public-id>.postgres.test.ts`. Import the handler directly as the default
from `@/api/handlers/…`. For destructive writes and IDs ending in `.update`,
require the Postgres workflow on creation, handler edits or access changes. Keep Postgres
coverage once enrolled. Register one
unconditional top-level
`testWriteWorkflow(handler, title, async verify => { … })` from
`@/api/tests/helpers/write-workflow`. For Postgres use
`testPostgresWriteWorkflow(handler, title, async (verify, databaseUrl) => { … },
"STELLA_RUN_POSTGRES_TESTS")`. See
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

Pass the supplied database URL to the awaited Postgres fixture and call
the verifier inside its callback. Seed an identified target. Set `before`
from the seed values independently of the read under test, so a filter
that hides the target fails before an audit event can mask it. Await
`verify({ read, before, refused, refusal, retry, success, after })` once
inside fixture cleanup. For a creation returning only `{ id }` with a
server-generated UUID, replace `success` and `after` with `created: id => …`
and `seededIds` derived from the initial collection.
Build the expected state from the seed and that ID, including the new row,
its unchanged neighbors and any audit event. The verifier calls this pure
projection before and after the write. Keep database reads in `read`.
See `apps/api/src/tests/workflows/billing-codes.create.postgres.test.ts`.
When a repeat must leave the saved result unchanged, use a fresh request
factory for `retry` and declare `replay: "same-success"` or the expected
`replay: { code, response }` refusal. The verifier checks the first success
before repeating the request, then checks the exact response and reads
the same saved state again. Include audit and handoff counts in that state.
For a generated-ID create with a JSON receipt, use a fresh request factory
with the same `Idempotency-Key` and `replay: "stored-response"`. The verifier
checks the replay header, status, original JSON body and saved state.
Keep simultaneous requests in the PostgreSQL contention tests.
For a shared limit, compete for the last slot through distinct entry
points. Observe the database lock wait, then verify both responses,
the exact committed set and audit counts. For an operation that needs a
parent, race a parent deletion against the child write. Exercise the
production transaction and validate the parent and available capacity
after locking the owning resource.
[test: apps/api/src/tests/workflows/lists.create.postgres.test.ts,
apps/api/src/handlers/contacts/import-delete-concurrency.postgres.test.ts]
Supply real handler contexts and explicit expected responses and state.
Read the stored projection afresh by identity. For destructive writes verify
that an adjacent record survives and check the audit effect where applicable.
For multi-step writes, exercise failure after the first step and verify
rollback or recovery. Never return the expected fixture from the reader or
stub the subject. [review]

When multiple clients or editors share an operation, test the common outcome
at its owner. Exercise each distinct way a client constructs the request,
chooses the target or decides it is safe to leave. Reopen from a fresh read
and compare the saved content and identity. [review]

For external effects, inspect the independent receiver or durable handoff.
Distinguish queued work from delivery. Where retries are possible, have the
receiver commit and lose the acknowledgement, then check the final effect
count and the caller's recovery. State which boundary the test reached. [review]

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

When correctness depends on event order, consider [TLA-ts](https://tla-ts.com/llms.txt)
to explore a bounded model. For example, check that an older save cannot
clear a newer edit, even when a retry races with a late reply. Replay each
counterexample against the implementation and turn confirmed failures into
regression tests. Report the bounds and assumptions of a passing model. [review]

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
- Use snapshots only when the serialized output is itself a stable, reviewable
  contract. Do not use snapshots as a substitute for behavioral assertions.
  [review]
- Detector and backstop tests use production-shaped inputs the detector can
  actually match. Assert the fixture reaches or differs on the fault boundary
  before asserting the protected outcome. [review]
- Where a map declares paths or cases, assert the declared and exercised sets
  are equal in both directions. Pin fixture literals that stand in for producer
  output with `satisfies` against the producer's return type. [review]
- For systemic bugs, test the class: fixed points for replay, matrices for
  tenant isolation, properties for parsers/normalizers, state-machine
  transitions for lifecycle code, and round trips for serialization.
  [review]
- Keep time, randomness, network, filesystem, and database ownership explicit
  in tests. Pin or inject them rather than relying on ambient machine state.
  [review]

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

For a recurring regression, keep the failing change in the nightly
mutation matrix. Give the failing assertion a stable oracle ID. A compile
error, a timeout or an unrelated failure does not demonstrate detection.
Keep active entry IDs and oracle IDs when moving code or renaming tests.
Keep either the mutation text or the test title stable in each change.
Split simultaneous rewrites across PRs so one link remains reviewable.
Retire an entry with a reason only when removing its target. Check one
case with `bun apps/api/scripts/chat-mutation-matrix.ts --only <id>`.
[check: bun scripts/workflow-evidence.ts]

The usual failure is a fixture the fault cannot reach. Assert the fixture
DIFFERS before asserting the equivalence: check
`expect(NFD(word)).not.toBe(NFC(word))` before asserting both normalize alike,
so a fixture that is already normalized cannot make the test vacuous.

## Production-shaped boundaries

Tests that bypass the real HTTP, proxy, or plugin boundary can stay green while
production fails at that boundary.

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
the flag alone can never prove the projection landed.

Treat the reconciler as part of the feature, not follow-up work: without it the
first divergence is invisible until a user reports missing data.

## Property failure discipline

Use `assertProperty(id, property, params?)` from `@stll/property-testing` for
new properties; give it an explicit stable id matching the test title so the
printed `bun test -t` command selects the property. Keep arbitraries beside the
code under test. PR and merge-queue runs use deterministic seeds; exploratory
runs belong to the private nightly tier.

A failing seed is a real bug: fix it, then pin the seed and counterexample path
in `packages/property-testing/property-seeds.json` after the fix merges. Extend
the generator or oracle to cover the input class. Never rerun until green.
Use neutral public seed notes; report sensitive counterexamples privately.
When an oracle conflicts with a documented contract, the contract wins: adapt
the oracle rather than changing intended behavior.
