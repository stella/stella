---
name: tear
description: Write and run Tear model-based tests (`*.tear.ts`) for stateful, concurrent, and protocol code in Stella. Use when testing async state machines, queues, caches, approval flows, or multi-step protocols where overlapping calls and action interleavings matter.
---

# Tear Model-Based Testing in Stella

Tear (`@anomaly/tear/mbt`) drives **real code** through seeded sequences of actions, including concurrent rounds (`concurrency: N`), checks invariants after every step, shrinks failures to a minimal repro, and prints an exact replay token (`tpbt1_…`).

## Boundary with `@stll/property-testing`

- Use **`@stll/property-testing` (`fast-check` + `assertProperty`)** for stateless input properties, parsers, normalizers, and simple response-order tests. Do **not** use `@anomaly/tear/pbt`.
- Use **Tear (`*.tear.ts`)** for stateful, concurrent, or multi-step protocol code (caches, queues, drains, approval lifecycles, backoff governors, client/server sync) where action sequences and overlapping calls expose races.

## Stella wiring

1. **Per-package dependency:** declare `"@anomaly/tear": "catalog:"` in the owning package's `devDependencies` (not root-only, so `dependencies:check` passes).
2. **Package scripts:** use the shared runner at `scripts/run-tear.ts` in the package's `test:tear` script. The runner owns the fixed seed and run budget. For explicit target lists (including the API), add the model there. Follow the owning package's test wiring and check `scripts/check-workspace-test-gating.ts`.
3. **Knip entry:** list `"src/**/*.tear.ts"` in the package's `entry` array in `knip.json`.
4. **Stella coding conventions apply:** use `TaggedError` (never bare `new Error()`), no `console.*`, `as const` unions, and avoid wall-clock time or `Math.random()` so `--replay <token> --twice` is deterministic; normalize any UUIDs in `observe` snapshots.

## Writing a `*.tear.ts` model

Start small (one local `host(...)`, 3 to 5 actions, 2 to 4 named invariants, `maxSteps: 12..18`, `concurrency: 2..3`):

```ts
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";

const myHost = host<App, Act, Reply, Snap>({
  open: () => createApp(),
  act: async (app, action) => /* perform one action */,
  observe: (app) => /* JSON-serializable snapshot at rest */,
});

export default test<Act, Record<string, never>, { app: typeof myHost }>({
  id: "my-model",
  maxSteps: 16,
  concurrency: 3,
  hosts: { app: myHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    return [choice<Act>({ op: "doWork" }, 2)];
  },
  act(w, a) {
    w.hosts.app.send(a);
  },
  check(w) {
    assert(w.snapshots.app.valid, "invariant-name", "why it failed");
    expect(w.snapshots.app.count, "count-check").toEqual(0);
  },
});
```

## Workflow and verification

1. **Run baseline:** `bun --filter @stll/concurrency test:tear` (or `bun --bun tear test packages/concurrency/src/ttl-flight-cache.tear.ts --seed 20260901 --runs 200`).
2. **Prove it can fail:** temporarily plant a bug in the target (or wire `bug: "name"` with `--plant-bug`), verify Tear shrinks the counterexample, replay the `tpbt1_…` token with `--twice` to confirm determinism, then revert the planted bug.
3. **Real failures are real bugs:** never mask a real bug with `knownBug(...)`; fix the bug and keep the model green.
4. **Name every assertion:** `assert(cond, "name", msg)` and `expect(val, "name")` identify failures for shrinking and grouping.
5. **`choices` and `check` are read-only and synchronous:** read `w.snapshots` and `w.state`; mutate `w.state` only in `act` and `reply`.

## Workflow models and database parity

Drive the production workflow with controlled dependencies. Put the schedule and observable contract in one test helper so a gated PostgreSQL test can drive the same workflow. Compare normalized outcomes with an independent expectation and inspect persisted state after each step. Include a successful recovery and a duplicate delivery. Use explicit lease expiry and retry eligibility instead of sleeps.

The cleanup model in `apps/api/src/tests/cleanup` injects takeover during a storage call. Tear explores longer histories. PostgreSQL enumerates every two-outcome prefix followed by recovery, using the real effect store. Replay controls the application schedule only. Database scheduling and storage service behavior are outside that guarantee.

```sh
bun --filter @stll/api test:tear
bun --filter @stll/api test:postgres src/tests/cleanup/recovery.postgres.test.ts
# From apps/api, replay a minimized failure twice
NODE_ENV=test STELLA_LOCAL_DEV=1 bun --bun tear test src/tests/cleanup/recovery.tear.ts --replay <tpbt1_token> --twice
```

For longer private runs, `bun run test:tear:soak` uses the UTC date as the seed and 500 runs per tracked model. Save failing model paths and replay tokens. Reproduce a campaign with `bun run test:tear:soak --seed 20261212 --runs 500`.

## Useful CLI flags

```sh
bun --bun tear test --seed 20260901 --runs 100
bun --bun tear test packages/concurrency/src/ttl-flight-cache.tear.ts --replay <tpbt1_token> --twice
bun --bun tear test packages/concurrency/src/ttl-flight-cache.tear.ts --record /tmp/rec && bun --bun tear view /tmp/rec
bun --bun tear view --explore packages/concurrency/src/ttl-flight-cache.tear.ts
```
