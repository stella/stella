/**
 * The guarded generation flip against a real PostgreSQL schema, with route
 * proofs made by the real census pass and seeding by the real walk, and a fake
 * engine that answers the census, the document count and the index
 * incarnation from maps (`tests/helpers/corpus-flip-fixture.ts`): the flip
 * happens only with every proof, each missing or stale proof refuses with its
 * own reason, a write that lands between the walk and the fenced phase is
 * caught (ahead of the walk's cursor or behind it), the database declining
 * the flip its locks or its time refuses as busy with nothing written, the
 * receipt's digest is reproducible from the stored row, a dry run is never
 * assigned a transaction id, and the replaced generation keeps taking every
 * change, so the same guard flips back.
 *
 * Not covered here: writers running concurrently with the fenced phase (the
 * embedded database has one connection). The lock order against a canonical
 * writer, the refusal instead of a wait, and a whole flip on the operator's
 * own connection and role run against PostgreSQL in
 * `scripts/corpus-generation.postgres.test.ts`.
 */
import { panic } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import { runUnderCorpusSchemaLane } from "@/api/db/corpus-schema-lane";
import type { Transaction } from "@/api/db/root";
import {
  caseLawDecisions,
  caseLawSources,
  corpusIndexGenerationFlips,
  corpusIndexGenerations,
  corpusIndexGenerationSeedingPasses,
  corpusIndexProjectionStates,
  corpusIndexRouteProofs,
  systemAuditRuns,
} from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  decideCorpusIndexFlipParityTx,
  walkCorpusIndexFlipCoverage,
} from "@/api/lib/legal-search/corpus-index-flip-parity";
import {
  CORPUS_INDEX_FLIP_LIMITS,
  type CorpusIndexFlipPlan,
  type CorpusIndexFlipRequest,
  prepareCorpusIndexGenerationFlip,
  readCorpusIndexAppliedDocumentsTx,
  runCorpusIndexGenerationFlip,
} from "@/api/lib/legal-search/corpus-index-generation-flip";
import { registeredCorpusIndexGroups } from "@/api/lib/legal-search/corpus-index-group-contract";
import {
  bindCorpusIndexGroupEnrollmentTx,
  withdrawCorpusIndexGroupEnrollmentTx,
} from "@/api/lib/legal-search/corpus-index-group-enrollment-store";
import { CORPUS_INDEX_MANIFESTS } from "@/api/lib/legal-search/corpus-index-manifest";
import { lockActiveCorpusProjectionSourceByIdTx } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { synchronizeLockedCaseLawProjectionBatchTx } from "@/api/lib/legal-search/corpus-index-projection-quarantine";
import {
  acceptCorpusIndexRouteProofAge,
  CORPUS_INDEX_ROUTE_PROOF_ACCEPTED_AGE_MAX_HOURS,
  CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS,
} from "@/api/lib/legal-search/corpus-index-route-proof-contract";
import { revokeCorpusIndexRouteProofTx } from "@/api/lib/legal-search/corpus-index-route-proof-store";
import { readCorpusIndexRouteSeedingsTx } from "@/api/lib/legal-search/corpus-index-route-seeding";
import { isPgError } from "@/api/lib/pg-error";
import { isRecord } from "@/api/lib/type-guards";
import {
  createCorpusFlipFixture,
  FLIP_V7 as V7,
  FLIP_V10 as V10,
  flipEntityId as entityId,
  type FlipGeneration as Generation,
  flipRouteOf as routeOf,
} from "@/api/tests/helpers/corpus-flip-fixture";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

const runInTransaction = async <T>(
  work: (tx: Transaction) => Promise<T>,
): Promise<T> =>
  await db.transaction(async (tx) => await work(testTransaction(tx)));

const fixture = createCorpusFlipFixture(runInTransaction);
const {
  ageProofs,
  engineClient,
  incarnations,
  lost,
  proveRoutes,
  readyPair,
  register,
  attestGroups,
  seedErased,
  seedPending,
  seedRoutes,
  seedShown,
} = fixture;

const dialect = new PgDialect();

type OnExecute = (text: string, tx: Transaction) => Promise<void>;

/**
 * `tx` showing `onExecute` every statement run through `execute`, with its
 * SQL text, before it runs; savepoints it opens are shown the same way.
 */
const observeTransaction = (tx: Transaction, onExecute: OnExecute) =>
  new Proxy(tx, {
    get(target, property) {
      if (property === "execute") {
        return async (query: Parameters<Transaction["execute"]>[0]) => {
          await onExecute(
            typeof query === "string"
              ? query
              : dialect.sqlToQuery(query.getSQL()).sql,
            target,
          );
          const executed: Awaited<ReturnType<Transaction["execute"]>> =
            await target.execute(query);
          return executed;
        };
      }
      if (property === "transaction") {
        return async <T>(work: (savepoint: Transaction) => Promise<T>) =>
          await target.transaction(
            async (savepoint) =>
              await work(observeTransaction(savepoint, onExecute)),
          );
      }
      const value: unknown = Reflect.get(target, property, target);
      const bound: unknown =
        typeof value === "function" ? value.bind(target) : value;
      return bound;
    },
  });

/**
 * A transaction runner that shows `onExecute` every statement the flip runs
 * through `execute`, with its SQL text, before it runs.
 */
const observedRunner =
  (onExecute: OnExecute) =>
  async <T>(work: (tx: Transaction) => Promise<T>): Promise<T> =>
    await runInTransaction(
      async (tx) => await work(observeTransaction(tx, onExecute)),
    );

/** Raise a real PostgreSQL error with `code` on `tx`, aborting it. */
const raiseOn = async (tx: Transaction, code: string) => {
  await tx.execute(
    sql.raw(
      `DO $$ BEGIN RAISE EXCEPTION 'injected' USING ERRCODE = '${code}'; END $$`,
    ),
  );
};

const request = (
  candidate: Generation,
  replacing: Generation | null,
  overrides: Partial<CorpusIndexFlipRequest> = {},
): CorpusIndexFlipRequest => ({
  family: "case_law",
  candidate,
  replacing: { type: "named", generation: replacing },
  // A fixture's changes are all younger than any watermark: none is lag.
  exemptMinutes: 0,
  coverage: { pageSize: 2, pageBudget: 100 },
  proofAge: {
    type: "maximum_age",
    maxAgeHours: CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS,
  },
  giveUp: [],
  ...overrides,
});

const prepare = async (
  flip: CorpusIndexFlipRequest,
  runner: typeof runInTransaction = runInTransaction,
) =>
  await prepareCorpusIndexGenerationFlip({
    runInTransaction: runner,
    engine: engineClient,
    request: flip,
  });

const requirePlan = (
  prepared: Awaited<ReturnType<typeof prepare>>,
): Extract<CorpusIndexFlipPlan, { type: "flip" }> => {
  if (prepared.isErr()) {
    return panic(`Flip refused in phase 1: ${prepared.error.message}`);
  }
  return prepared.value.type === "flip"
    ? prepared.value
    : panic("Expected a flip plan");
};

const commit = async (
  plan: Extract<CorpusIndexFlipPlan, { type: "flip" }>,
  mode: "dry_run" | "apply" = "apply",
  runner: typeof runInTransaction = runInTransaction,
) =>
  await runCorpusIndexGenerationFlip(
    runner,
    plan,
    mode === "apply"
      ? { mode, actor: "operator:test", reason: "flip under test" }
      : { mode },
  );

const flip = async (candidate: Generation, replacing: Generation | null) =>
  await commit(requirePlan(await prepare(request(candidate, replacing))));

/** The refusal's class and reason, phase 1 or phase 2. */
const refusalOf = (
  outcome:
    Awaited<ReturnType<typeof prepare>> | Awaited<ReturnType<typeof commit>>,
) =>
  outcome.isErr()
    ? `${outcome.error.refusal.class}:${outcome.error.refusal.reason}`
    : "none";

const statuses = async () =>
  Object.fromEntries(
    (
      await db
        .select({
          generation: corpusIndexGenerations.generation,
          status: corpusIndexGenerations.status,
        })
        .from(corpusIndexGenerations)
    ).map(({ generation, status }) => [generation, status]),
  );

const receipts = async () =>
  await db
    .select({
      id: corpusIndexGenerationFlips.id,
      fromGeneration: corpusIndexGenerationFlips.fromGeneration,
      toGeneration: corpusIndexGenerationFlips.toGeneration,
      actor: corpusIndexGenerationFlips.actor,
      evidenceDigest: corpusIndexGenerationFlips.evidenceDigest,
    })
    .from(corpusIndexGenerationFlips)
    .orderBy(corpusIndexGenerationFlips.flippedAt);

/** Nothing moved: the pair as `readyPair` left it, no receipt, no audit run. */
const expectNothingWritten = async () => {
  expect(await statuses()).toEqual({ [V7]: "serving", [V10]: "building" });
  expect(await receipts()).toEqual([]);
  expect(await db.select().from(systemAuditRuns)).toEqual([]);
};

// timeout: builds the PGlite schema from every migration.
beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
}, 120_000);

afterAll(async () => {
  await client.close();
});

const resetDatabase = async () => {
  await db.execute(
    sql.raw(
      'TRUNCATE TABLE "corpus_index_generations", "corpus_index_projection_states", "corpus_index_projection_intents", "corpus_index_generation_flips", "corpus_index_group_enrollments", "system_audit_runs", "case_law_sources" CASCADE',
    ),
  );
  fixture.reset();
};

beforeEach(resetDatabase);

test("the flip can proceed while the Council of Europe index is not enrolled", async () => {
  await readyPair("coe");
  expect(incarnations.has(`${V10}_coe`)).toBe(false);
  expect(
    await db
      .select({ id: caseLawDecisions.id })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.country, "COE"))
      .limit(1),
  ).toEqual([]);
  const plan = requirePlan(await prepare(request(V10, V7)));
  expect((await commit(plan)).isOk()).toBe(true);
  expect(await statuses()).toEqual({ [V7]: "building", [V10]: "serving" });
});

test("a dry run checks everything and is never assigned a transaction id; the flip swaps the pair with a receipt", async () => {
  await readyPair();
  const plan = requirePlan(await prepare(request(V10, V7)));
  expect(plan.walk?.coverage).toMatchObject({ type: "complete", walked: 3 });

  // The dry run's transaction, read at its very end: no row was written or
  // locked, so PostgreSQL never assigned it a transaction id.
  const assigned: unknown[] = [];
  const dry = await commit(
    plan,
    "dry_run",
    async (work) =>
      await runInTransaction(async (tx) => {
        const result = await work(tx);
        assigned.push(
          executedRows(
            await tx.execute(
              sql`SELECT pg_current_xact_id_if_assigned()::text AS xid`,
            ),
          ).at(0),
        );
        return result;
      }),
  );
  expect(dry.isOk() && dry.value.type).toBe("checked");
  expect(assigned).toEqual([{ xid: null }]);
  await expectNothingWritten();

  const flipped = await commit(plan);
  if (flipped.isErr() || flipped.value.type !== "flipped") {
    panic(`Expected a flip: ${refusalOf(flipped)}`);
  }
  expect(await statuses()).toEqual({ [V7]: "building", [V10]: "serving" });
  expect(flipped.value.evidence).toMatchObject({
    from: V7,
    to: V10,
    registry: {
      candidate: { generation: V10, updatedAtUs: plan.candidate.updatedAtUs },
      serving: { generation: V7, updatedAtUs: plan.serving?.updatedAtUs },
    },
    parity: {
      exemptMinutes: 0,
      walk: {
        pages: 2,
        walked: 3,
        last: entityId(3),
        insertWatermark: { type: "indexed" },
      },
      coverageWalked: 3,
      tail: { type: "read", walked: 0 },
      behindCursor: { type: "read", inserted: 0, reread: 0, missing: 0 },
    },
  });
  expect(await receipts()).toEqual([
    {
      id: flipped.value.receiptId,
      fromGeneration: V7,
      toGeneration: V10,
      actor: "operator:test",
      evidenceDigest: flipped.value.evidenceDigest,
    },
  ]);
  expect(
    await db
      .select({
        subject: systemAuditRuns.subject,
        counts: systemAuditRuns.counts,
      })
      .from(systemAuditRuns)
      .where(eq(systemAuditRuns.actor, "system:corpus-generation-operator")),
  ).toEqual([
    {
      subject: flipped.value.evidence.auditRun ?? panic("no audit run named"),
      counts: { registered: 0, promoted: 1, demoted: 1 },
    },
  ]);
  // A plan is spent: the registry moved, so it cannot flip twice.
  expect(refusalOf(await commit(plan))).toBe("registry:generation_changed");
});

test("the receipt's digest is reproducible from the stored row and covers actor, reason and the flip instant", async () => {
  await readyPair();
  const flipped = await flip(V10, V7);
  if (flipped.isErr() || flipped.value.type !== "flipped") {
    panic(`Expected a flip: ${refusalOf(flipped)}`);
  }
  // Recomputed from the row alone, by an expression written out here.
  const recomputed = executedRows(
    await db.execute(sql`
      SELECT evidence_digest,
        encode(sha256(convert_to(jsonb_build_object(
          'family', family, 'from', from_generation, 'to', to_generation,
          'actor', actor, 'reason', reason,
          'flippedAtUs', (extract(epoch FROM flipped_at) * 1000000)::bigint,
          'evidence', evidence)::text, 'UTF8')), 'hex') AS recomputed,
        evidence ->> 'auditRun' AS audit_run
      FROM corpus_index_generation_flips
    `),
  );
  expect(recomputed).toEqual([
    {
      evidence_digest: flipped.value.evidenceDigest,
      recomputed: flipped.value.evidenceDigest,
      audit_run: flipped.value.evidence.auditRun,
    },
  ]);
  // Every covered column is bound to the digest: changing one breaks it.
  for (const change of [
    sql`actor = 'operator:other'`,
    sql`reason = 'another go'`,
    sql`flipped_at = flipped_at + interval '1 microsecond'`,
    sql`evidence = evidence || '{"to": "case_law_v7"}'::jsonb`,
  ]) {
    // db-await-in-loop: one rejected update per covered column
    const updated = await Promise.allSettled([
      db.execute(sql`UPDATE corpus_index_generation_flips SET ${change}`),
    ]).then(([settlement]): unknown =>
      settlement.status === "fulfilled" ? "updated" : settlement.reason,
    );
    expect(isPgError(updated, "23514")).toBe(true);
  }
});

test("each missing or stale proof refuses with its own reason, and nothing moves", async () => {
  await readyPair();
  // Phase 1 refusals.
  expect(refusalOf(await prepare(request(V10, V10)))).toBe(
    "registry:replacing_mismatch",
  );
  await db
    .update(corpusIndexRouteProofs)
    .set({
      provenPassStartedAt: sql`clock_timestamp() - interval '2 hours'`,
    })
    .where(eq(corpusIndexRouteProofs.indexId, routeOf(V10)));
  expect(
    refusalOf(
      await prepare(
        request(V10, V7, {
          proofAge: { type: "maximum_age", maxAgeHours: 1 },
        }),
      ),
    ),
  ).toBe("route_proofs:not_current");
  await db
    .delete(corpusIndexRouteProofs)
    .where(eq(corpusIndexRouteProofs.indexId, routeOf(V10)));
  expect(refusalOf(await prepare(request(V10, V7)))).toBe(
    "route_proofs:not_current",
  );
  await proveRoutes(V10);
  incarnations.set(routeOf(V10), `${routeOf(V10)}:01JSECOND`);
  expect(refusalOf(await prepare(request(V10, V7)))).toBe(
    "engine:index_replaced",
  );
  incarnations.set(routeOf(V10), `${routeOf(V10)}:01JFIRST`);
  lost.set(routeOf(V10), 1);
  expect(refusalOf(await prepare(request(V10, V7)))).toBe(
    "engine:documents_missing",
  );
  lost.clear();
  // A decision v7 shows at a newer epoch than v10 does, older than the
  // watermark: v10 would show a stale copy.
  await seedShown(V7, 2, 2);
  await seedPending(V10, 2, 2);
  const stale = requirePlan(await prepare(request(V10, V7)));
  expect(refusalOf(await commit(stale))).toBe("parity:regressions");
  await seedShown(V10, 2, 2);
  await proveRoutes(V10);
  // Phase 2 refusals: seeding of either generation.
  await db
    .delete(corpusIndexGenerationSeedingPasses)
    .where(eq(corpusIndexGenerationSeedingPasses.generation, V7));
  expect(refusalOf(await flip(V10, V7))).toBe("seeding:serving_unseeded");
  await seedRoutes(V7);
  await db
    .delete(corpusIndexGenerationSeedingPasses)
    .where(eq(corpusIndexGenerationSeedingPasses.generation, V10));
  expect(refusalOf(await flip(V10, V7))).toBe("seeding:candidate_unseeded");
  await seedRoutes(V10);
  await expectNothingWritten();
  expect((await flip(V10, V7)).isOk()).toBe(true);
});

test("the engine is read after the coverage walk: an index replaced while the walk runs is refused", async () => {
  await readyPair();
  // The walk's first page replaces v10's index, as a rebuild of it would.
  const replaced = await prepare(
    request(V10, V7),
    observedRunner(async (text) => {
      if (text.includes("AS last_entity_id")) {
        incarnations.set(routeOf(V10), `${routeOf(V10)}:01JREBUILT`);
      }
    }),
  );
  expect(refusalOf(replaced)).toBe("engine:index_replaced");
});

test("a write that lands between the walk and the fence is caught under the fence, ahead of the cursor or behind it", async () => {
  await readyPair();
  // A newer decision v7 shows, with no state in v10, after the walk ended:
  // the tail the fenced phase reads finds it.
  let plan = requirePlan(await prepare(request(V10, V7)));
  await seedShown(V7, 7);
  expect(refusalOf(await commit(plan))).toBe("parity:regressions");
  await seedShown(V10, 7);
  await proveRoutes(V10);

  // A change v7 applies to a decision the walk already passed, which v10
  // has not applied yet.
  plan = requirePlan(await prepare(request(V10, V7)));
  await seedShown(V7, 1, 3);
  await seedPending(V10, 1, 3);
  expect(refusalOf(await commit(plan))).toBe("parity:regressions");
  await seedShown(V10, 1, 3);
  await proveRoutes(V10);

  // A decision v7 shows that is created BEHIND the walk's cursor (an older
  // id, in a page the walk already read) with no state in v10: a writer that
  // projects the serving generation only. Neither the tail nor the
  // regression statement reads it; the read above the walk's insert
  // watermark does.
  plan = requirePlan(await prepare(request(V10, V7)));
  expect(plan.walk?.last).toBe(entityId(7));
  await seedShown(V7, 0);
  const behind = await commit(plan);
  expect(refusalOf(behind)).toBe("parity:regressions");
  expect(behind.isErr() && behind.error.details).toContain(
    `no state: ${entityId(0)}`,
  );
  await seedShown(V10, 0);
  await proveRoutes(V10);

  // A decision v7 wanted erased and v10 never had a state for (so the walk
  // found nothing missing) that v7 alone comes to show after its page was
  // read: the walk listed it, and the fenced phase probes it again.
  await seedErased(V7, 4);
  plan = requirePlan(await prepare(request(V10, V7)));
  expect(plan.walk?.uncovered).toEqual({
    type: "listed",
    entityIds: [entityId(4)],
  });
  await seedShown(V7, 4);
  expect(refusalOf(await commit(plan))).toBe("parity:regressions");
  await seedShown(V10, 4);
  await proveRoutes(V10);

  // A route proven again after the engine was read: the fence never trusts a
  // proof the engine check did not see.
  plan = requirePlan(await prepare(request(V10, V7)));
  await db
    .update(corpusIndexRouteProofs)
    .set({ provenAt: sql`clock_timestamp()` })
    .where(eq(corpusIndexRouteProofs.indexId, routeOf(V10)));
  expect(refusalOf(await commit(plan))).toBe("route_proofs:proof_changed");

  // Any lifecycle change of either generation.
  plan = requirePlan(await prepare(request(V10, V7)));
  await db
    .update(corpusIndexGenerations)
    .set({ updatedAt: sql`clock_timestamp()` })
    .where(eq(corpusIndexGenerations.generation, V7));
  expect(refusalOf(await commit(plan))).toBe("registry:generation_changed");
  expect(await statuses()).toEqual({ [V7]: "serving", [V10]: "building" });
  expect(await receipts()).toEqual([]);
});

test("the database declining the flip its locks or its time is busy, never undecided, and writes nothing", async () => {
  await readyPair();
  const plan = requirePlan(await prepare(request(V10, V7)));
  // Each failure raised for real on the fenced transaction, at the
  // statement named: a lock not granted, a statement timeout, a deadlock.
  for (const [marker, code, expected] of [
    [
      "lock_corpus_projection_mutations_exclusive",
      "55P03",
      "busy:lock_unavailable",
    ],
    [
      "lock_corpus_projection_mutations_exclusive",
      "57014",
      "busy:statement_timeout",
    ],
    ["AS last_entity_id", "57014", "busy:statement_timeout"],
    ["AS inserted", "57014", "busy:statement_timeout"],
    ["pending_walk", "57014", "busy:statement_timeout"],
    ["pending_walk", "40P01", "busy:deadlock_victim"],
  ] as const) {
    // db-await-in-loop: one injected failure per run, each on a fresh transaction
    const outcome = await commit(
      plan,
      "apply",
      observedRunner(async (text, tx) => {
        if (text.includes(marker)) {
          await raiseOn(tx, code);
        }
      }),
    );
    expect(`${marker} ${code}: ${refusalOf(outcome)}`).toBe(
      `${marker} ${code}: ${expected}`,
    );
    await expectNothingWritten();
  }
  // Phase 1 is busy too, and names its phase and the limit of the statement
  // that was refused: a walk page or a census fetch under the pool's
  // statement timeout, a lock wait there under the server's lock timeout,
  // and the insert watermark's wait for the fence under its own. A
  // statement timeout during that wait is a typed refusal, not a failure.
  const prepareLimits = CORPUS_INDEX_FLIP_LIMITS.prepare;
  const prepareStatement = {
    type: "statement_timeout",
    ms: prepareLimits.statementTimeoutMs,
  } as const;
  for (const [marker, code, reason, limit] of [
    ["AS last_entity_id", "57014", "statement_timeout", prepareStatement],
    ["FETCH FORWARD", "57014", "statement_timeout", prepareStatement],
    [
      "AS last_entity_id",
      "55P03",
      "lock_unavailable",
      { type: "lock_timeout", ms: prepareLimits.lockTimeoutMs },
    ],
    [
      "lock_corpus_projection_mutations_exclusive",
      "55P03",
      "lock_unavailable",
      { type: "lock_timeout", ms: prepareLimits.watermarkLockTimeoutMs },
    ],
    [
      "lock_corpus_projection_mutations_exclusive",
      "57014",
      "statement_timeout",
      prepareStatement,
    ],
  ] as const) {
    // db-await-in-loop: one injected failure per run, each on a fresh phase 1
    const prepared = await prepare(
      request(V10, V7),
      observedRunner(async (text, tx) => {
        if (text.includes(marker)) {
          await raiseOn(tx, code);
        }
      }),
    );
    const refusal = prepared.isErr()
      ? prepared.error
      : panic(`${marker} ${code}: not refused`);
    expect({ marker, code, refusal: refusal.refusal }).toEqual({
      marker,
      code,
      refusal: { class: "busy", reason, phase: { type: "prepare" }, limit },
    });
    expect(refusal.message).toContain("phase 1 (prepare)");
    expect(refusal.message).toContain(
      limit.ms === null ? "the server's default" : `${String(limit.ms)} ms`,
    );
  }
  // Phase 2 names its own.
  const fenced = await commit(
    plan,
    "dry_run",
    observedRunner(async (text, tx) => {
      if (text.includes("AS inserted")) {
        await raiseOn(tx, "57014");
      }
    }),
  );
  const commitStatementMs = CORPUS_INDEX_FLIP_LIMITS.commit.statementTimeoutMs;
  expect(fenced.isErr() && fenced.error.refusal).toEqual({
    class: "busy",
    reason: "statement_timeout",
    phase: { type: "commit" },
    limit: { type: "statement_timeout", ms: commitStatementMs },
  });
  expect(fenced.isErr() && fenced.error.message).toContain(
    `phase 2 (under the fence) (a statement ran past ${String(commitStatementMs)} ms`,
  );

  // The operator lane's budget runs out as the fenced work finishes, before
  // the commit: the lane aborts the transaction, so nothing is written.
  const controller = new AbortController();
  const laneSpent = await commit(
    plan,
    "apply",
    async (work) =>
      await runUnderCorpusSchemaLane({
        database: {
          transaction: async (fn) =>
            await db.transaction(async (tx) => await fn(testTransaction(tx))),
        },
        signal: controller.signal,
        work: async (tx: Transaction) => {
          const result = await work(tx);
          controller.abort(new DOMException("budget spent", "TimeoutError"));
          controller.signal.throwIfAborted();
          return result;
        },
      }),
  );
  expect(refusalOf(laneSpent)).toBe("busy:lane_budget_spent");
  await expectNothingWritten();
  expect((await commit(plan)).isOk()).toBe(true);
});

test("the replaced generation keeps taking every change and the same guard flips back, lag exempt only within the watermark", async () => {
  await readyPair();
  expect((await flip(V10, V7)).isOk()).toBe(true);
  expect(await statuses()).toEqual({ [V7]: "building", [V10]: "serving" });

  // A decision written now gets a state in both generations, by the
  // ordinary writer.
  const sourceId = toSafeId<"caseLawSource">(
    "0198e331-e578-7000-8000-000000000a01",
  );
  const decisionId = toSafeId<"caseLawDecision">(entityId(9));
  await runInTransaction(async (tx) => {
    await tx
      .insert(caseLawSources)
      .values({ id: sourceId, adapterKey: "flip-test", name: "Flip test" });
    await tx.insert(caseLawDecisions).values({
      id: decisionId,
      sourceId,
      caseNumber: "9 As 1/2020",
      court: "Naczelny Sąd Administracyjny",
      country: "POL",
      language: "pl",
      contentHash: "9".repeat(64),
    });
    const lock = await lockActiveCorpusProjectionSourceByIdTx(tx, {
      family: "case_law",
      sourceId,
    });
    if (lock === null) {
      panic("expected an active projection lock");
    }
    await synchronizeLockedCaseLawProjectionBatchTx(tx, {
      lock,
      sourceId,
      decisionIds: [decisionId],
    });
  });
  expect(
    (
      await db
        .select({ generation: corpusIndexProjectionStates.generation })
        .from(corpusIndexProjectionStates)
        .where(eq(corpusIndexProjectionStates.entityId, decisionId))
        .orderBy(corpusIndexProjectionStates.generation)
    ).map(({ generation }) => generation),
  ).toEqual([V10, V7]);
  // Its seeding and route proofs are kept, so the flip back is guarded alike.
  expect(
    await runInTransaction(
      async (tx) =>
        await readCorpusIndexRouteSeedingsTx(tx, {
          family: "case_law",
          generation: V7,
        }),
    ),
  ).not.toBeNull();

  // After its demotion, v10 (serving) applies a change to decision 2 that
  // v7 was handed and has not applied yet: flipping back would serve the
  // older copy, so the guard refuses.
  await seedShown(V10, 2, 2);
  await seedPending(V7, 2, 2);
  expect(refusalOf(await flip(V7, V10))).toBe("parity:regressions");
  // v7 applies it: the demoted generation kept taking the change.
  await seedShown(V7, 2, 2);
  await proveRoutes(V7);

  // A change v7 was handed just now and has not applied: lag younger than
  // the watermark. Exempt with the decided 20 minutes, refused with none.
  await seedShown(V10, 3, 2);
  await seedPending(V7, 3, 2);
  const back = requirePlan(
    await prepare(request(V7, V10, { exemptMinutes: 0 })),
  );
  expect(refusalOf(await commit(back))).toBe("parity:regressions");
  const exempt = requirePlan(
    await prepare(request(V7, V10, { exemptMinutes: 20 })),
  );
  const flippedBack = await commit(exempt);
  if (flippedBack.isErr() || flippedBack.value.type !== "flipped") {
    panic(`Expected a flip back: ${refusalOf(flippedBack)}`);
  }
  expect(flippedBack.value.evidence.parity).toMatchObject({
    exemptMinutes: 20,
    exempt: 1,
  });
  expect(await statuses()).toEqual({ [V7]: "serving", [V10]: "building" });
  expect(
    (await receipts()).map(({ fromGeneration, toGeneration }) => [
      fromGeneration,
      toGeneration,
    ]),
  ).toEqual([
    [V7, V10],
    [V10, V7],
  ]);
  // v7 serves decision 2 at the epoch it applied after its demotion.
  expect(
    await db
      .select({ appliedEpoch: corpusIndexProjectionStates.appliedEpoch })
      .from(corpusIndexProjectionStates)
      .where(
        and(
          eq(corpusIndexProjectionStates.generation, V7),
          eq(corpusIndexProjectionStates.entityId, entityId(2)),
        ),
      ),
  ).toEqual([{ appliedEpoch: 2n }]);
});

test("a family's first flip needs the candidate's proofs and seeding only", async () => {
  await register(V10, "building");
  await seedShown(V10, 1);
  await attestGroups(V10);
  await proveRoutes(V10);
  await seedRoutes(V10);
  const plan = requirePlan(await prepare(request(V10, null)));
  expect(plan.walk).toBeNull();
  const flipped = await commit(plan);
  expect(flipped.isOk() && flipped.value.type).toBe("flipped");
  expect(await statuses()).toEqual({ [V10]: "serving" });
  expect((await receipts()).at(0)).toMatchObject({
    fromGeneration: null,
    toGeneration: V10,
  });
  expect((await prepare(request(V10, null))).isOk()).toBe(true);
});

const HOUR_US = 3_600_000_000;

/** A flip request whose operator accepts unrevoked proofs up to `hours` old. */
const accepting = (
  candidate: Generation,
  replacing: Generation | null,
  hours: number,
) =>
  request(candidate, replacing, {
    proofAge: {
      type: "operator_acceptance",
      acceptance:
        acceptCorpusIndexRouteProofAge(hours) ??
        panic(`Not an acceptable age: ${String(hours)}`),
    },
  });

test("an operator's acceptance is wider than the maximum age and within the hard bound, or none", () => {
  for (const hours of [
    0,
    CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS,
    CORPUS_INDEX_ROUTE_PROOF_ACCEPTED_AGE_MAX_HOURS + 1,
    100.5,
    Number.NaN,
  ]) {
    expect(acceptCorpusIndexRouteProofAge(hours)).toBeNull();
  }
  for (const hours of [
    CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS + 1,
    CORPUS_INDEX_ROUTE_PROOF_ACCEPTED_AGE_MAX_HOURS,
  ]) {
    expect(acceptCorpusIndexRouteProofAge(hours)?.hours).toBe(hours);
  }
});

test("a proof past the maximum age refuses by default; the operator's acceptance takes it for that flip, judged again under the fence, and the receipt records it", async () => {
  await readyPair();
  await ageProofs(V10, CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS + 1);
  const refused = await prepare(request(V10, V7));
  expect(refusalOf(refused)).toBe("route_proofs:not_current");
  expect(refused.isErr() && refused.error.details).toContain(
    `${routeOf(V10)}: expired (proving pass started ${
      (
        await db
          .select({
            startedUs: sql<string>`(extract(epoch FROM ${corpusIndexRouteProofs.provenPassStartedAt}) * 1000000)::bigint::text`,
          })
          .from(corpusIndexRouteProofs)
          .where(eq(corpusIndexRouteProofs.indexId, routeOf(V10)))
      ).at(0)?.startedUs ?? panic("no proof row")
    } us, 73.0 h ago)`,
  );

  // Judged under the fence by the plan's own acceptance: a proof that ages
  // past it between the phases refuses there.
  const outgrown = requirePlan(await prepare(accepting(V10, V7, 100)));
  await ageProofs(V10, 101);
  expect(refusalOf(await commit(outgrown, "dry_run"))).toBe(
    "route_proofs:not_current",
  );
  await ageProofs(V10, CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS + 1);

  const plan = requirePlan(await prepare(accepting(V10, V7, 100)));
  expect(plan.proofs.length).toBeGreaterThan(0);
  expect(new Set(plan.proofs.map(({ currentBy }) => currentBy))).toEqual(
    new Set(["operator_acceptance"]),
  );
  const flipped = await commit(plan);
  if (flipped.isErr() || flipped.value.type !== "flipped") {
    panic(`Expected a flip: ${refusalOf(flipped)}`);
  }
  expect(flipped.value.evidence.proofAge).toEqual({
    type: "operator_acceptance",
    maximumAgeHours: CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS,
    acceptedHours: 100,
  });
  // As stored: the rule, and per route the proving pass's start and its age
  // under the fence.
  const stored = executedRows(
    await db.execute(sql`
      SELECT evidence -> 'proofAge' AS proof_age,
        evidence -> 'routeProofs' AS route_proofs
      FROM corpus_index_generation_flips
    `),
  );
  expect(stored).toHaveLength(1);
  expect(stored.at(0)).toMatchObject({
    proof_age: flipped.value.evidence.proofAge,
  });
  const routeProofs = flipped.value.evidence.routeProofs;
  expect(stored.at(0)).toMatchObject({
    route_proofs: routeProofs,
  });
  expect(routeProofs.map(({ indexId }) => indexId)).toEqual(
    plan.proofs.map(({ indexId }) => indexId),
  );
  for (const proof of routeProofs) {
    const planned =
      plan.proofs.find(({ indexId }) => indexId === proof.indexId) ??
      panic(`No planned proof of ${proof.indexId}`);
    expect(proof.provenPassStartedAtUs).toBe(planned.provenPassStartedAtUs);
    expect(proof.currentBy).toBe("operator_acceptance");
    expect(Number(proof.provenPassAgeUs)).toBeGreaterThanOrEqual(
      Number(planned.provenPassAgeUs),
    );
    expect(Number(proof.provenPassAgeUs)).toBeGreaterThan(
      CORPUS_INDEX_ROUTE_PROOF_MAX_AGE_HOURS * HOUR_US,
    );
    expect(Number(proof.provenPassAgeUs)).toBeLessThan(74 * HOUR_US);
  }
});

test("an operator's acceptance takes age only: revoked, never proven, unattested and replaced routes still refuse", async () => {
  await readyPair();
  const widest = CORPUS_INDEX_ROUTE_PROOF_ACCEPTED_AGE_MAX_HOURS;
  const aged = async () => {
    await ageProofs(V10, 100);
    expect((await prepare(accepting(V10, V7, widest))).isOk()).toBe(true);
  };
  await aged();
  const route = {
    family: "case_law",
    generation: V10,
    indexId: routeOf(V10),
  } as const;

  // Older than the acceptance: expired.
  const tooOld = await prepare(accepting(V10, V7, 99));
  expect(refusalOf(tooOld)).toBe("route_proofs:not_current");
  expect(tooOld.isErr() && tooOld.error.details.join("\n")).toContain(
    `${routeOf(V10)}: expired`,
  );

  // Revoked.
  await runInTransaction(
    async (tx) =>
      await revokeCorpusIndexRouteProofTx(tx, route, "present_drift"),
  );
  const revoked = await prepare(accepting(V10, V7, widest));
  expect(refusalOf(revoked)).toBe("route_proofs:not_current");
  expect(revoked.isErr() && revoked.error.details).toContain(
    `${routeOf(V10)}: revoked (present_drift)`,
  );
  await proveRoutes(V10);
  await aged();

  // Never proven.
  await db
    .delete(corpusIndexRouteProofs)
    .where(eq(corpusIndexRouteProofs.indexId, routeOf(V10)));
  const never = await prepare(accepting(V10, V7, widest));
  expect(refusalOf(never)).toBe("route_proofs:not_current");
  expect(never.isErr() && never.error.details).toContain(
    `${routeOf(V10)}: never proven`,
  );
  await proveRoutes(V10);
  await aged();

  // Unattested: a group under a contract of its own, withdrawn.
  const manifest = CORPUS_INDEX_MANIFESTS[V10];
  const enrolled =
    registeredCorpusIndexGroups(manifest).find(
      ({ contractVersion }) => contractVersion !== "base",
    ) ?? panic("v10 enrolls no group of its own");
  await runInTransaction(
    async (tx) =>
      await withdrawCorpusIndexGroupEnrollmentTx(tx, {
        manifest,
        indexGroup: enrolled.indexGroup,
        actor: "service:flip-test",
        reason: "index rebuilt",
      }),
  );
  const unattested = await prepare(accepting(V10, V7, widest));
  expect(refusalOf(unattested)).toBe("route_proofs:not_current");
  expect(
    unattested.isErr() &&
      unattested.error.details.some((line) =>
        line.startsWith(`${enrolled.indexId}: group not attested`),
      ),
  ).toBe(true);
  await runInTransaction(async (tx) => {
    await bindCorpusIndexGroupEnrollmentTx(tx, {
      manifest,
      indexGroup: enrolled.indexGroup,
    });
  });
  await attestGroups(V10);
  await proveRoutes(V10);
  await aged();

  // Replaced: the engine holds another incarnation than the proof walked.
  incarnations.set(routeOf(V10), `${routeOf(V10)}:01JSECOND`);
  expect(refusalOf(await prepare(accepting(V10, V7, widest)))).toBe(
    "engine:index_replaced",
  );
  incarnations.set(routeOf(V10), `${routeOf(V10)}:01JFIRST`);
  await expectNothingWritten();
  expect(
    (
      await commit(requirePlan(await prepare(accepting(V10, V7, widest))))
    ).isOk(),
  ).toBe(true);
});

test("the flip back, with the pair reversed, takes an older proof only by the operator's acceptance", async () => {
  await readyPair();
  expect((await flip(V10, V7)).isOk()).toBe(true);
  await ageProofs(V7, 100);
  expect(refusalOf(await prepare(request(V7, V10)))).toBe(
    "route_proofs:not_current",
  );
  const back = await commit(
    requirePlan(await prepare(accepting(V7, V10, 120))),
  );
  if (back.isErr() || back.value.type !== "flipped") {
    panic(`Expected a flip back: ${refusalOf(back)}`);
  }
  expect(back.value.evidence).toMatchObject({
    from: V10,
    to: V7,
    proofAge: { type: "operator_acceptance", acceptedHours: 120 },
  });
  expect(await statuses()).toEqual({ [V7]: "serving", [V10]: "building" });
});

/** The census as one statement, the shape the fetches must agree with. */
const oneStatementCensus = async (indexId: string) =>
  executedRows(
    await db.execute(sql`
      SELECT count(*)::int AS "appliedRevisions",
        coalesce(sum(named.expected), 0)::float8 AS expected
      FROM ${corpusIndexProjectionStates} state
      JOIN LATERAL (
        SELECT intent.expected_document_count AS expected
        FROM corpus_index_projection_intents intent
        WHERE intent.id = state.applied_revision
        LIMIT 1
      ) named ON true
      WHERE state.family = 'case_law'
        AND state.generation = ${V10}
        AND state.applied_index_id = ${indexId}
        AND state.applied_action = 'upsert'
        AND state.applied_revision IS NOT NULL
    `),
  ).at(0);

const CENSUS_STATE_KINDS = ["shown", "pending", "erased", "none"] as const;

/**
 * Seed v10 with one state per entity of `kinds`, then read the applied
 * census in fetches of `fetchRows`, counting the fetch statements it runs.
 */
const censusOf = async (
  kinds: readonly (typeof CENSUS_STATE_KINDS)[number][],
  fetchRows: number,
) => {
  await resetDatabase();
  await register(V10, "building");
  for (const [index, kind] of kinds.entries()) {
    const n = index + 1;
    switch (kind) {
      case "shown":
        // db-await-in-loop: fixture rows, in order
        await seedShown(V10, n);
        break;
      case "pending":
        // db-await-in-loop: fixture rows, in order
        await seedPending(V10, n, 1);
        break;
      case "erased":
        // db-await-in-loop: fixture rows, in order
        await seedErased(V10, n);
        break;
      case "none":
        break;
      default:
        kind satisfies never;
        panic("Unhandled census state kind");
    }
  }
  let fetches = 0;
  const paged = await observedRunner(async (text) => {
    if (text.includes("FETCH FORWARD")) {
      fetches += 1;
    }
  })(
    async (tx) =>
      await readCorpusIndexAppliedDocumentsTx(
        tx,
        { family: "case_law", generation: V10, indexId: routeOf(V10) },
        fetchRows,
      ),
  );
  return {
    paged,
    oneStatement: await oneStatementCensus(routeOf(V10)),
    fetches,
  };
};

test(
  "flip.applied-census-fetches-equal-one-statement",
  async () => {
    const fetchRows = 3;
    // The page boundaries: no applied state, exactly one fetch's worth, and
    // one more, so a last short fetch ends the read.
    for (const [shown, fetches] of [
      [0, 1],
      [fetchRows, 2],
      [fetchRows + 1, 2],
    ] as const) {
      // db-await-in-loop: each case reseeds the one database
      const census = await censusOf(
        Array.from({ length: shown }, () => "shown" as const),
        fetchRows,
      );
      expect(census.paged.appliedRevisions).toBe(shown);
      expect(census.oneStatement).toEqual(census.paged);
      expect(census.fetches).toBe(fetches);
    }
    await assertProperty(
      "flip.applied-census-fetches-equal-one-statement",
      fc.asyncProperty(
        fc.array(fc.constantFrom(...CENSUS_STATE_KINDS), { maxLength: 9 }),
        fc.integer({ min: 1, max: 4 }),
        async (kinds, rows) => {
          const census = await censusOf(kinds, rows);
          expect(census.oneStatement).toEqual(census.paged);
          // Every fetch but the last is full: each statement reads at most
          // `rows` states, and the census takes no more statements than that.
          expect(census.fetches).toBe(
            Math.floor(census.paged.appliedRevisions / rows) + 1,
          );
        },
      ),
      { numRuns: 12 },
    );
  },
  propertyTestTimeout(240_000),
);

test("every inserted state takes its insert order, which no update changes", async () => {
  await register(V10, "building");
  await seedErased(V10, 1);
  await seedErased(V10, 2);
  // A value an insert names is replaced by the sequence's.
  await db.execute(sql`
    INSERT INTO ${corpusIndexProjectionStates}
      (family, generation, entity_id, desired_action, desired_epoch,
        applied_action, applied_epoch, applied_at, created_seq)
    VALUES ('case_law', ${V10}, ${entityId(3)}, 'erase', 1,
      'erase', 1, clock_timestamp(), 1)
  `);
  const stamped = (
    await db
      .select({ createdSeq: corpusIndexProjectionStates.createdSeq })
      .from(corpusIndexProjectionStates)
      .orderBy(corpusIndexProjectionStates.entityId)
  ).map(({ createdSeq }) => createdSeq);
  expect(stamped.every((value) => value !== null)).toBe(true);
  expect(stamped).toEqual(
    stamped.toSorted((left, right) => (left ?? 0) - (right ?? 0)),
  );
  expect(new Set(stamped).size).toBe(3);
  expect(stamped.at(2)).not.toBe(1);

  // An update may not move it.
  const moved = await db
    .execute(
      sql`UPDATE ${corpusIndexProjectionStates} SET created_seq = NULL WHERE entity_id = ${entityId(1)}`,
    )
    .then(() => "updated")
    .catch((error: unknown) =>
      isPgError(error, "P0001")
        ? "refused"
        : panic("unexpected update failure", error),
    );
  expect(moved).toBe("refused");
});

test("a pair seeded before states took an insert order flips, and a state inserted behind the cursor after the walk is still caught", async () => {
  await readyPair();
  // As every state inserted before the column existed: no insert order.
  // One transaction, so a failed update leaves the guard as it was, and the
  // guard goes back to firing in every session.
  await db.transaction(async (tx) => {
    for (const statement of [
      "ALTER TABLE corpus_index_projection_states DISABLE TRIGGER corpus_projection_states_created_seq_fixed",
      "UPDATE corpus_index_projection_states SET created_seq = NULL",
      "ALTER TABLE corpus_index_projection_states ENABLE ALWAYS TRIGGER corpus_projection_states_created_seq_fixed",
    ]) {
      // db-await-in-loop: three fixture statements, in order
      await tx.execute(sql.raw(statement));
    }
  });
  expect(
    await db
      .select({ entityId: corpusIndexProjectionStates.entityId })
      .from(corpusIndexProjectionStates)
      .where(sql`${corpusIndexProjectionStates.createdSeq} IS NOT NULL`),
  ).toEqual([]);
  const legacy = requirePlan(await prepare(request(V10, V7)));
  const checked = await commit(legacy, "dry_run");
  expect(checked.isOk() && checked.value.type).toBe("checked");

  // A decision v7 alone shows, inserted after the walk behind its cursor:
  // the only stamped state, and the one the fenced read finds.
  await seedShown(V7, 0);
  const behind = await commit(legacy, "dry_run");
  expect(refusalOf(behind)).toBe("parity:regressions");
  expect(behind.isErr() && behind.error.details).toContain(
    `no state: ${entityId(0)}`,
  );
});

test("the fenced read takes every state inserted since the walk up to its bound, and one more leaves the verdict undecided", async () => {
  await readyPair();
  const plan = requirePlan(await prepare(request(V10, V7)));
  const walk = plan.walk ?? panic("the pair has a serving generation");
  // Three decisions both generations show, inserted after the walk began.
  for (const n of [4, 5, 6]) {
    // db-await-in-loop: fixture rows, in order
    await seedShown(V7, n);
    // db-await-in-loop: fixture rows, in order
    await seedShown(V10, n);
  }
  const decideWith = async (insertedMax: number) =>
    await runInTransaction(
      async (tx) =>
        await decideCorpusIndexFlipParityTx(tx, walk, {
          exemptMinutes: 0,
          insertedMax,
        }),
    );
  const atBound = await decideWith(3);
  expect(atBound.isOk() && atBound.value.behindCursor).toMatchObject({
    type: "read",
    inserted: 3,
    missing: 0,
  });
  expect(atBound.isOk() && atBound.value.verdict).toEqual({
    type: "no_regression",
  });
  const pastBound = await decideWith(2);
  expect(pastBound.isOk() && pastBound.value.behindCursor).toEqual({
    type: "unprovable",
    reason: "too_many_inserted",
  });
  expect(pastBound.isOk() && pastBound.value.verdict).toMatchObject({
    type: "undecided",
    reason: "too_many_inserted",
  });
});

test("while the insert-order index is not ready the flip is undecided, and a walk that cannot prove coverage takes no watermark", async () => {
  await readyPair();
  const index = "corpus_index_projection_states_created_seq_idx";
  const definition = executedRows(
    await db.execute(
      sql`SELECT pg_catalog.pg_get_indexdef(${index}::regclass) AS definition`,
    ),
  ).at(0);
  const recreate =
    isRecord(definition) && typeof definition["definition"] === "string"
      ? definition["definition"]
      : panic("the insert-order index is missing");
  await db.execute(sql.raw(`DROP INDEX ${index}`));
  try {
    const plan = requirePlan(await prepare(request(V10, V7)));
    expect(plan.walk?.insertWatermark).toEqual({ type: "unindexed" });
    const refused = await commit(plan, "dry_run");
    expect(refusalOf(refused)).toBe("undecided:parity_undecided");
    expect(refused.isErr() && refused.error.message).toContain(
      "insert_order_unindexed",
    );
  } finally {
    await db.execute(sql.raw(recreate));
  }

  // No page budget, or a resumed walk: nothing behind the cursor can be
  // proven, so the walk never asks for the exclusive fence.
  for (const coverage of [
    { pageSize: 2, pageBudget: 0, resumeFrom: null },
    { pageSize: 2, pageBudget: 10, resumeFrom: { after: entityId(1) } },
  ]) {
    const statements: string[] = [];
    // db-await-in-loop: one walk per case
    const walked = await walkCorpusIndexFlipCoverage({
      runInTransaction: observedRunner(async (text) => {
        statements.push(text);
      }),
      family: "case_law",
      candidate: V10,
      coverage,
    });
    expect(walked.isOk() && walked.value.insertWatermark).toEqual({
      type: "not_taken",
    });
    expect(
      statements.filter((text) =>
        text.includes("lock_corpus_projection_mutations_exclusive"),
      ),
    ).toEqual([]);
  }
});
