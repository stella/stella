import { panic } from "better-result";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { type SQL, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import type { Transaction } from "@/api/db/root";
import {
  caseLawDecisions,
  caseLawSources,
  corpusIndexGenerations,
} from "@/api/db/schema";
import { decisionDocketColumns } from "@/api/handlers/case-law/ingestion/pipeline/decision-docket-columns";
import { toSafeId } from "@/api/lib/branded-types";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  corpusProjectionCleanupClaimPage,
  corpusProjectionCleanupDecisionQuery,
  corpusProjectionDueErasureCleanupQuery,
  corpusProjectionFullDeleteTaskQuery,
  corpusProjectionOldestDueCleanupQuery,
  corpusProjectionSettlementTaskWalk,
} from "@/api/lib/legal-search/corpus-index-projection-cleanup-store";
import { CORPUS_PROJECTION_DELETE_TASK_MAX_REVISIONS } from "@/api/lib/legal-search/corpus-index-projection-engine";
import { legacyServedCopyRetirePageQuery } from "@/api/lib/legal-search/corpus-index-projection-legacy-retire";
import { CORPUS_PROJECTION_WORK_SCOPE_MAX_ENTITY_COUNT } from "@/api/lib/legal-search/corpus-index-projection-scope";
import {
  CASE_LAW_UNSETTLED_DELETE_SCAN_CAP,
  CASE_LAW_WAITING_REPLACEMENT_SCAN_CAP,
  caseLawUnsettledDeleteHoldsQuery,
  caseLawWaitingReplacementsQuery,
} from "@/api/lib/observability/case-law-freshness-metrics";
import { planLines } from "@/api/tests/helpers/explain-plan";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const INDEX_ID = "case_law_v5_cs_sk";
const GENERATION = "case_law_v5";
/** Converged entities: served, nothing queued. */
const CONVERGED = 2000;
/** Unserved revisions queued for cleanup after the served backlog. */
const UNSERVED = 200;
const LIMIT = 64;

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

beforeEach(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  await db.insert(corpusIndexGenerations).values({
    family: "case_law",
    generation: GENERATION,
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(
      CORPUS_INDEX_MANIFESTS.case_law_v5,
    ),
    status: "building",
  });
});

afterEach(async () => {
  await client.close();
});

const entity = (offset: string) =>
  `('00000000-0000-4000-8000-' || lpad(to_hex(${offset}), 12, '0'))::uuid`;
const revision = (prefix: string, offset: string) =>
  `('00000000-0000-4000-${prefix}-' || lpad(to_hex(${offset}), 12, '0'))::uuid`;

/**
 * Entities served by an applied revision. With `waiting`, their desired epoch
 * has moved on: a replacement waiting, served at the old revision. With
 * `queuedAt`, the served revision was queued for cleanup at that instant, as
 * an earlier release's replacement preparation left it.
 */
const seedServed = async ({
  first,
  count,
  waiting,
  queuedAt,
}: {
  first: number;
  count: number;
  waiting: boolean;
  queuedAt: string | null;
}) => {
  const last = first + count - 1;
  const status = queuedAt === null ? "'applied'" : "'cleanup_pending'";
  const barrier =
    queuedAt === null ? "NULL::timestamptz" : "'2026-07-01'::timestamptz";
  const queued =
    queuedAt === null
      ? "NULL::timestamptz"
      : `'${queuedAt}'::timestamptz + (i || ' seconds')::interval`;
  await db.execute(
    sql.raw(`
      INSERT INTO corpus_index_projection_intents
        (id, family, generation, entity_id, epoch, fingerprint, index_id, status,
         expected_document_count, append_started_at, append_committed_at,
         applied_at, append_publish_barrier_at, cleanup_not_before,
         created_at, updated_at)
      SELECT ${revision("9000", "i")}, 'case_law', '${GENERATION}',
        ${entity("i")}, 1, lpad(to_hex(i), 64, '0'), '${INDEX_ID}', ${status},
        3, '2026-07-01'::timestamptz, '2026-07-01'::timestamptz,
        '2026-07-01'::timestamptz,
        ${barrier}, ${queued},
        '2026-07-01'::timestamptz, '2026-07-01'::timestamptz
      FROM generate_series(${first}, ${last}) AS i
    `),
  );
  await db.execute(
    sql.raw(`
      INSERT INTO corpus_index_projection_states
        (family, generation, entity_id, desired_action, desired_epoch,
         desired_fingerprint, desired_index_id, work_status, applied_action,
         applied_epoch, applied_revision, applied_fingerprint, applied_index_id,
         applied_at, created_at, updated_at)
      SELECT 'case_law', '${GENERATION}', ${entity("i")}, 'upsert',
        ${waiting ? 2 : 1}, lpad(to_hex(i), 64, '${waiting ? "d" : "0"}'),
        '${INDEX_ID}', 'eligible', 'upsert', 1, ${revision("9000", "i")},
        lpad(to_hex(i), 64, '0'), '${INDEX_ID}', '2026-07-01'::timestamptz,
        '2026-07-01'::timestamptz,
        ('2026-07-15'::timestamptz + (i || ' seconds')::interval)
      FROM generate_series(${first}, ${last}) AS i
    `),
  );
};

/** Revisions queued for cleanup that no state names. */
const seedUnserved = async (first: number, count: number) => {
  await db.execute(
    sql.raw(`
      INSERT INTO corpus_index_projection_intents
        (id, family, generation, entity_id, epoch, fingerprint, index_id, status,
         append_started_at, append_publish_barrier_at, cleanup_not_before,
         last_error, created_at, updated_at)
      SELECT ${revision("e000", "i")}, 'case_law', '${GENERATION}',
        ${entity("i")}, 1, lpad(to_hex(i), 64, 'e'), '${INDEX_ID}',
        'cleanup_pending', '2026-08-01'::timestamptz,
        '2026-08-01'::timestamptz,
        ('2026-08-01'::timestamptz + (i || ' seconds')::interval),
        'projection append lease expired with unknown outcome',
        '2026-08-01'::timestamptz, '2026-08-01'::timestamptz
      FROM generate_series(${first}, ${first + count - 1}) AS i
    `),
  );
};

const analyze = async () => {
  await db.execute(sql.raw("VACUUM ANALYZE corpus_index_projection_intents"));
  await db.execute(sql.raw("VACUUM ANALYZE corpus_index_projection_states"));
};

type Plan = { lines: string[]; rows: number; buffers: number };

const explain = async (
  query: (tx: Transaction) => SQL,
  {
    sort = "walk",
  }: {
    /**
     * `walk` pins the production shape of an unscoped page, which walks the
     * claim index in order. `planner` leaves the sort to the planner, as a
     * page of a few named entities sorts their handful of revisions.
     */
    sort?: "walk" | "planner";
  } = {},
): Promise<Plan> =>
  await db.transaction(async (transaction) => {
    const tx = asTestRaw<Transaction>(transaction);
    // A table this small lets the planner hash or sort where production,
    // with millions of rows, walks the index; pin the production shape.
    await tx.execute(sql`SET LOCAL enable_hashjoin = off`);
    await tx.execute(sql`SET LOCAL enable_mergejoin = off`);
    await tx.execute(sql`SET LOCAL enable_material = off`);
    if (sort === "walk") {
      await tx.execute(sql`SET LOCAL enable_sort = off`);
      await tx.execute(sql`SET LOCAL enable_incremental_sort = off`);
    }
    const lines = planLines(
      await tx.execute(sql`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) ${query(tx)}`),
    );
    const plan = lines.join("\n");
    const rows = Number(/actual (?:time=\S+ )?rows=(\d+)/u.exec(plan)?.[1]);
    const topBuffers = /^\s*Buffers: shared hit=(\d+)(?: read=(\d+))?/mu.exec(
      plan,
    );
    const buffers =
      Number(topBuffers?.[1] ?? Number.NaN) + Number(topBuffers?.[2] ?? 0);
    if (!Number.isFinite(rows) || !Number.isFinite(buffers)) {
      return panic(`EXPLAIN output is not measurable:\n${plan}`);
    }
    return { lines, rows, buffers };
  });

const claimPage = (tx: Transaction) =>
  corpusProjectionCleanupClaimPage(tx, {
    family: "case_law",
    generation: GENERATION,
    indexId: INDEX_ID,
    limit: LIMIT,
    scopedEntityIds: null,
    excludedIntentIds: [],
  }).getSQL();

// timeout: seeds and vacuums thousands of rows in PGlite, with no signal to await.
test("the cleanup claim reads one page of its queue, however many served revisions head it", async () => {
  await seedServed({
    first: 1,
    count: CONVERGED,
    waiting: false,
    queuedAt: null,
  });
  const BACKLOG = 500;
  await seedServed({
    first: CONVERGED + 1,
    count: BACKLOG,
    waiting: true,
    queuedAt: "2026-07-10",
  });
  await seedUnserved(CONVERGED + 10 * BACKLOG + 1, UNSERVED);
  await analyze();
  const small = await explain(claimPage);
  const text = small.lines.join("\n");
  expect(small.rows).toBe(LIMIT);
  expect(text).not.toContain("Seq Scan");
  // The queue is walked in its order off an index on the status and the
  // not-before instant, and reads one row past the page.
  const queueScan =
    /Index Scan using corpus_index_projection_intents_(?:cleanup_claim|work)_idx on corpus_index_projection_intents \(actual [^)]*rows=(\d+)/u.exec(
      text,
    );
  expect(Number(queueScan?.[1])).toBeLessThanOrEqual(LIMIT + 1);
  // Whether a revision is served is one probe of the unique pointer index.
  expect(text).toContain(
    "corpus_index_projection_states_applied_revision_uidx",
  );

  // Ten times the served backlog ahead of the queue costs the page nothing:
  // the claim restores or claims every row it reads, so the next turn
  // starts past them.
  await seedServed({
    first: CONVERGED + BACKLOG + 1,
    count: 9 * BACKLOG,
    waiting: true,
    queuedAt: "2026-07-05",
  });
  await analyze();
  const large = await explain(claimPage);
  expect(large.rows).toBe(LIMIT);
  expect(large.buffers).toBeLessThanOrEqual(Math.round(small.buffers * 1.25));
  expect(large.buffers / large.rows).toBeLessThanOrEqual(25);
}, 600_000);

// timeout: seeds and vacuums thousands of rows in PGlite, with no signal to await.
test("an erasure's claim page reads its entities alone, however long the queue ahead", async () => {
  // The erasing entities are the newest in the queue, behind every other
  // revision in claim order.
  const ERASING = CORPUS_PROJECTION_WORK_SCOPE_MAX_ENTITY_COUNT;
  const scoped = (backlog: number) => (tx: Transaction) =>
    corpusProjectionCleanupClaimPage(tx, {
      family: "case_law",
      generation: GENERATION,
      indexId: INDEX_ID,
      limit: CORPUS_PROJECTION_DELETE_TASK_MAX_REVISIONS,
      scopedEntityIds: Array.from(
        { length: ERASING },
        (_, index) =>
          `00000000-0000-4000-8000-${(backlog + index + 1).toString(16).padStart(12, "0")}`,
      ),
      excludedIntentIds: [],
    }).getSQL();
  const BACKLOG = 4000;
  await seedUnserved(1, BACKLOG + ERASING);
  await analyze();
  const expectShape = (plan: Plan) => {
    const text = plan.lines.join("\n");
    expect(plan.rows).toBe(ERASING);
    // From the named entities' revisions, keyed on the entity, never a walk
    // of the queue.
    expect(text).toMatch(
      /(?:Index|Bitmap Index) Scan on corpus_index_projection_intents_(?:entity|outstanding)_idx|Index Scan using corpus_index_projection_intents_(?:entity|outstanding)_idx/u,
    );
    expect(text).not.toContain(
      "using corpus_index_projection_intents_cleanup_claim_idx",
    );
    expect(text).not.toContain("Seq Scan on corpus_index_projection_intents");
  };
  const small = await explain(scoped(BACKLOG), { sort: "planner" });
  expectShape(small);

  // The newest entities of a queue five times as long cost the page no more.
  const LARGE = 5 * BACKLOG;
  await seedUnserved(BACKLOG + ERASING + 1, LARGE);
  await analyze();
  const large = await explain(scoped(BACKLOG + LARGE), { sort: "planner" });
  expectShape(large);
  expect(large.buffers).toBeLessThanOrEqual(Math.round(small.buffers * 1.25));
}, 600_000);

const SOURCE_ID = toSafeId<"caseLawSource">(
  "00000000-0000-4000-a000-000000000001",
);

/** Canonical decisions for the served entities, each with a trail of its own. */
const seedDecisions = async (
  first: number,
  count: number,
  trailRows: number,
) => {
  const numbers = Array.from({ length: count }, (_, index) => first + index);
  await db.insert(caseLawDecisions).values(
    numbers.map((number) => ({
      id: toSafeId<"caseLawDecision">(
        `00000000-0000-4000-8000-${number.toString(16).padStart(12, "0")}`,
      ),
      sourceId: SOURCE_ID,
      ...decisionDocketColumns({
        caseNumber: `${number} As 1/2020`,
        caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        country: "CZE",
      }),
      court: "Nejvyšší správní soud",
      country: "CZE",
      language: "cs",
      contentHash: "f".repeat(64),
      projectionEpoch: 3n,
    })),
  );
  // Indexing rows, and one withdrawal recorded before the copy was reserved.
  await db.execute(
    sql.raw(`
      INSERT INTO case_law_index_jobs (id, decision_id, operation, status, created_at)
      SELECT gen_random_uuid(), ${entity("i")},
        CASE WHEN j = 1 THEN 'withdraw' ELSE 'index' END, 'succeeded',
        '2026-05-01'::timestamptz + (j || ' minutes')::interval
      FROM generate_series(${first}, ${first + count - 1}) AS i,
        generate_series(1, ${trailRows}) AS j
    `),
  );
};

// timeout: seeds and vacuums thousands of rows in PGlite, with no signal to await.
test("the claim's decision probes the erasure records of its page alone, however long the trail", async () => {
  await db.insert(caseLawSources).values({
    id: SOURCE_ID,
    adapterKey: "cleanup-claim-plan-test",
    name: "Cleanup claim plan test",
  });
  await seedServed({
    first: 1,
    count: LIMIT,
    waiting: true,
    queuedAt: "2026-07-10",
  });
  // Two desired changes behind, so every row reaches the records.
  await db.execute(
    sql.raw("UPDATE corpus_index_projection_states SET desired_epoch = 3"),
  );
  await seedServed({
    first: LIMIT + 1,
    count: CONVERGED,
    waiting: false,
    queuedAt: null,
  });
  const TRAIL = 12;
  const OTHERS = 200;
  await seedDecisions(1, LIMIT + OTHERS, TRAIL);
  const analyzeRecords = async () => {
    await analyze();
    await db.execute(sql.raw("VACUUM ANALYZE case_law_decisions"));
    await db.execute(sql.raw("VACUUM ANALYZE case_law_index_jobs"));
  };
  await analyzeRecords();
  const queued = await db.execute<{ id: string }>(
    sql.raw(`
      SELECT id::text AS id FROM corpus_index_projection_intents
      WHERE status = 'cleanup_pending'
    `),
  );
  const intentIds = queued.rows.map(({ id }) =>
    toSafeId<"corpusIndexProjectionIntent">(id),
  );
  const decide = (tx: Transaction) =>
    corpusProjectionCleanupDecisionQuery(tx, {
      family: "case_law",
      intentIds,
    });
  // The fixture reaches the records: without them no row would be kept.
  const decided = await db.transaction(
    async (tx) => await decide(asTestRaw<Transaction>(tx)),
  );
  expect(decided.map(({ disposition }) => disposition)).toEqual(
    Array.from({ length: LIMIT }, () => "kept_superseded"),
  );

  const decision = (tx: Transaction) => decide(tx).getSQL();
  const small = await explain(decision);
  const text = small.lines.join("\n");
  expect(small.rows).toBe(LIMIT);
  expect(text).not.toContain("Seq Scan");
  expect(text).not.toContain("hashed SubPlan");
  expect(text).toContain("case_law_index_jobs_decision_idx");
  expect(text).toContain("case_law_decisions_pkey");

  // Five times the corpus and its trail costs the same page nothing.
  await seedDecisions(LIMIT + OTHERS + 1, 4 * OTHERS, TRAIL);
  await analyzeRecords();
  const large = await explain(decision);
  expect(large.rows).toBe(LIMIT);
  expect(large.lines.join("\n")).not.toContain("Seq Scan");
  expect(large.buffers).toBeLessThanOrEqual(Math.round(small.buffers * 1.5));
  expect(large.buffers / large.rows).toBeLessThanOrEqual(40);

  // The page's own decisions gain ten times their trail in rows the records
  // do not match (indexing runs since the reservation), measured on its own.
  await db.execute(
    sql.raw(`
      INSERT INTO case_law_index_jobs (id, decision_id, operation, status, created_at)
      SELECT gen_random_uuid(), ${entity("i")}, 'index', 'succeeded',
        '2026-07-02'::timestamptz + (j || ' minutes')::interval
      FROM generate_series(1, ${LIMIT}) AS i,
        generate_series(1, ${10 * TRAIL}) AS j
    `),
  );
  await analyzeRecords();
  const own = await explain(decision);
  expect(own.rows).toBe(LIMIT);
  expect(own.lines.join("\n")).not.toContain("Seq Scan");
  expect(own.buffers).toBeLessThanOrEqual(Math.round(small.buffers * 1.5));
  expect(own.buffers / own.rows).toBeLessThanOrEqual(40);
}, 600_000);

/**
 * Delete tasks whose revisions wait in `cleanup_committed`, each with
 * `perTask` revisions, as receipts leave them: the triggers queue each task.
 */
const seedCommittedTasks = async (
  firstTask: number,
  tasks: number,
  perTask: number,
) => {
  await db.execute(
    sql.raw(`
      INSERT INTO corpus_index_projection_intents
        (id, family, generation, entity_id, epoch, fingerprint, index_id, status,
         expected_document_count, append_started_at, append_publish_barrier_at,
         cleanup_not_before, cleanup_started_at, delete_opstamp,
         delete_task_created_at, created_at, updated_at)
      SELECT ${revision("c000", "i")}, 'case_law', '${GENERATION}',
        ${entity("i")}, 1, lpad(to_hex(i), 64, 'c'), '${INDEX_ID}',
        'cleanup_committed', 3, '2026-08-01'::timestamptz,
        '2026-08-01'::timestamptz, '2026-08-01'::timestamptz,
        ('2026-08-02'::timestamptz + ((i / ${perTask}) || ' seconds')::interval),
        i / ${perTask},
        ('2026-08-02'::timestamptz + ((i / ${perTask}) || ' seconds')::interval),
        '2026-08-01'::timestamptz, '2026-08-01'::timestamptz
      FROM generate_series(${firstTask * perTask}, ${(firstTask + tasks) * perTask - 1}) AS i
    `),
  );
};

const SETTLEMENT_PLAN = 16;

const settlementPlan = (tx: Transaction) =>
  corpusProjectionSettlementTaskWalk(tx, {
    family: "case_law",
    generation: GENERATION,
    indexId: INDEX_ID,
    limit: SETTLEMENT_PLAN,
    scopedEntityIds: null,
  }).getSQL();

// timeout: seeds and vacuums thousands of rows in PGlite, with no signal to await.
test("the settlement claim plans one page of tasks, however long the committed backlog", async () => {
  const PER_TASK = 10;
  const TASKS = 100;
  await seedCommittedTasks(0, TASKS, PER_TASK);
  await analyze();
  await db.execute(
    sql.raw("VACUUM ANALYZE corpus_index_projection_delete_tasks"),
  );
  const queued = await db.execute<{ count: number }>(
    sql.raw(
      "SELECT count(*)::int AS count FROM corpus_index_projection_delete_tasks",
    ),
  );
  // The fixture reaches the queue: every task got its row from the trigger.
  expect(queued.rows).toEqual([{ count: TASKS }]);
  // Both backlogs walk the queue's claim index alone: no sequential scan,
  // no revision lookup.
  const expectTaskWalk = (plan: Plan) => {
    const text = plan.lines.join("\n");
    expect(plan.rows).toBe(SETTLEMENT_PLAN);
    expect(text).not.toContain("Seq Scan");
    expect(text).not.toContain("corpus_index_projection_intents");
    const taskScan =
      /Index Scan using corpus_index_projection_delete_tasks_claim_idx on corpus_index_projection_delete_tasks \(actual [^)]*rows=(\d+)/u.exec(
        text,
      );
    expect(Number(taskScan?.[1])).toBe(SETTLEMENT_PLAN);
  };
  const small = await explain(settlementPlan);
  expectTaskWalk(small);

  // Ten times the committed backlog costs the plan nothing.
  await seedCommittedTasks(TASKS, 9 * TASKS, PER_TASK);
  await analyze();
  await db.execute(
    sql.raw("VACUUM ANALYZE corpus_index_projection_delete_tasks"),
  );
  const large = await explain(settlementPlan);
  expectTaskWalk(large);
  expect(large.buffers).toBeLessThanOrEqual(Math.round(small.buffers * 1.25));
  expect(large.buffers / large.rows).toBeLessThanOrEqual(3);
}, 600_000);

const dueOptions = {
  family: "case_law",
  generation: GENERATION,
  indexId: INDEX_ID,
  scopedEntityIds: null,
} as const;

/** Entities of the generation that desire an erasure, none of them queued. */
const seedPendingErasures = async (first: number, count: number) => {
  await db.execute(
    sql.raw(`
      INSERT INTO corpus_index_projection_states
        (family, generation, entity_id, desired_action, desired_epoch,
         work_status, created_at, updated_at)
      SELECT 'case_law', '${GENERATION}', ${entity("i")}, 'erase', 2,
        'eligible', '2026-07-01'::timestamptz, '2026-07-01'::timestamptz
      FROM generate_series(${first}, ${first + count - 1}) AS i
    `),
  );
};

// timeout: seeds and vacuums tens of thousands of rows in PGlite, with no signal to await.
test("each cleanup turn's coalescing reads cost the same, however long the queue", async () => {
  await seedServed({
    first: 1,
    count: CONVERGED,
    waiting: false,
    queuedAt: null,
  });
  const PENDING_ERASURES = 20;
  await seedPendingErasures(CONVERGED + 1, PENDING_ERASURES);
  const QUEUE = CORPUS_PROJECTION_DELETE_TASK_MAX_REVISIONS + 1000;
  await seedUnserved(100_000, QUEUE);
  await analyze();

  const oldest = (tx: Transaction) =>
    corpusProjectionOldestDueCleanupQuery(tx, dueOptions).getSQL();
  const erasure = (tx: Transaction) =>
    corpusProjectionDueErasureCleanupQuery(
      tx,
      dueOptions,
      CORPUS_PROJECTION_WORK_SCOPE_MAX_ENTITY_COUNT,
    ).getSQL();
  const full = (tx: Transaction) =>
    corpusProjectionFullDeleteTaskQuery(
      tx,
      dueOptions,
      CORPUS_PROJECTION_DELETE_TASK_MAX_REVISIONS,
    ).getSQL();
  const measure = async () => ({
    oldest: await explain(oldest),
    erasure: await explain(erasure),
    full: await explain(full),
  });
  const expectShape = (plans: Awaited<ReturnType<typeof measure>>) => {
    for (const plan of Object.values(plans)) {
      expect(plan.lines.join("\n")).not.toContain("Seq Scan");
    }
    // The head of the queue, off its claim index.
    expect(plans.oldest.rows).toBe(1);
    expect(plans.oldest.lines.join("\n")).toContain(
      "corpus_index_projection_intents_cleanup_claim_idx",
    );
    // From the few states that owe an erasure to their revisions.
    expect(plans.erasure.rows).toBe(0);
    expect(plans.erasure.lines.join("\n")).toContain(
      "corpus_index_projection_states_erase_pending_idx",
    );
    // A whole task's last revision, read from the claim index alone.
    expect(plans.full.rows).toBe(1);
    expect(plans.full.lines.join("\n")).toContain(
      "Index Only Scan using corpus_index_projection_intents_cleanup_claim_idx",
    );
  };
  const small = await measure();
  expectShape(small);

  // Four times the queue costs no read more: each stops at its bound.
  await seedUnserved(200_000, 4 * QUEUE);
  await analyze();
  const large = await measure();
  expectShape(large);
  for (const key of ["oldest", "full"] as const) {
    expect(large[key].buffers).toBeLessThanOrEqual(
      Math.round(small[key].buffers * 1.25),
    );
  }
  // The erasure read is one probe of the revision index per state that owes
  // an erasure, whatever the queue holds: its cost follows those states, and
  // only the probe's depth follows the table.
  for (const plans of [small, large]) {
    expect(plans.erasure.buffers / PENDING_ERASURES).toBeLessThanOrEqual(4);
  }
}, 600_000);

// timeout: seeds and vacuums thousands of rows in PGlite, with no signal to await.
test("the one-off legacy pass reads one page of the replacement index", async () => {
  await seedServed({
    first: 1,
    count: CONVERGED,
    waiting: false,
    queuedAt: null,
  });
  await seedServed({
    first: CONVERGED + 1,
    count: 1000,
    waiting: true,
    queuedAt: null,
  });
  await analyze();
  for (const after of [
    null,
    {
      indexId: INDEX_ID,
      updatedAt: "2026-07-15 00:05:00+00",
      entityId: "00000000-0000-4000-8000-000000000000",
    },
  ]) {
    // db-await-in-loop: one plan per cursor shape
    const page = await explain(() =>
      legacyServedCopyRetirePageQuery({
        family: "case_law",
        generation: GENERATION,
        after,
        limit: LIMIT,
      }),
    );
    const text = page.lines.join("\n");
    expect(text).not.toContain("Seq Scan");
    expect(text).toContain(
      "corpus_index_projection_states_replacement_route_idx",
    );
    expect(page.rows).toBe(LIMIT);
    expect(page.buffers / page.rows).toBeLessThanOrEqual(25);
  }
}, 600_000);

// timeout: seeds and vacuums thousands of rows in PGlite, with no signal to await.
test("the waiting-replacement gauge walks only the replacement index", async () => {
  await seedServed({
    first: 1,
    count: CONVERGED,
    waiting: false,
    queuedAt: null,
  });
  await seedServed({
    first: CONVERGED + 1,
    count: 300,
    waiting: true,
    queuedAt: null,
  });
  // Named, but queued for cleanup by an earlier release: not served, so not
  // counted as waiting at a served revision.
  await seedServed({
    first: CONVERGED + 301,
    count: 50,
    waiting: true,
    queuedAt: "2026-07-10",
  });
  await analyze();
  const gauge = await explain(() =>
    caseLawWaitingReplacementsQuery(GENERATION),
  );
  const text = gauge.lines.join("\n");
  expect(text).not.toContain("Seq Scan");
  expect(text).toContain(
    "corpus_index_projection_states_replacement_route_idx",
  );
  expect(text).not.toContain("corpus_index_projection_states_pkey");
  const counted = await db.execute<{ index_id: string; count: number }>(
    caseLawWaitingReplacementsQuery(GENERATION),
  );
  expect(counted.rows).toEqual([
    expect.objectContaining({ index_id: INDEX_ID, count: 300 }),
  ]);
}, 600_000);

// timeout: seeds and vacuums thousands of rows in PGlite, with no signal to await.
test("the waiting-replacement gauge stops at its bound behind a long uncounted prefix", async () => {
  // Older than every waiting replacement, and none of them counted: their
  // revisions were queued for cleanup by an earlier release.
  const PREFIX = CASE_LAW_WAITING_REPLACEMENT_SCAN_CAP + 500;
  await seedServed({
    first: 1,
    count: PREFIX,
    waiting: true,
    queuedAt: "2026-07-10",
  });
  await seedServed({
    first: PREFIX + 1,
    count: 50,
    waiting: true,
    queuedAt: null,
  });
  await analyze();
  const gauge = await explain(() =>
    caseLawWaitingReplacementsQuery(GENERATION),
  );
  const text = gauge.lines.join("\n");
  expect(text).not.toContain("Seq Scan");
  const walked = gauge.lines
    .filter((line) =>
      line.includes("corpus_index_projection_states_replacement_route_idx"),
    )
    .map((line) => Number(/actual [^)]*rows=(\d+)/u.exec(line)?.[1]));
  expect(walked.length).toBeGreaterThan(0);
  expect(Math.max(...walked)).toBeLessThanOrEqual(
    CASE_LAW_WAITING_REPLACEMENT_SCAN_CAP + 1,
  );
  // The window holds no waiting replacement, so neither the count nor the
  // oldest age is known: both are reported as unmeasured, not as zero.
  const counted = await db.execute<{
    index_id: string;
    count: number | null;
    age: number | null;
  }>(caseLawWaitingReplacementsQuery(GENERATION));
  expect(counted.rows).toEqual([
    { index_id: INDEX_ID, count: null, age: null },
  ]);
}, 600_000);

/** Lost replacements of served entities, each under a committed delete. */
const seedCommitted = async (first: number, count: number) => {
  await db.execute(
    sql.raw(`
      INSERT INTO corpus_index_projection_intents
        (id, family, generation, entity_id, epoch, fingerprint, index_id, status,
         append_started_at, append_publish_barrier_at, cleanup_not_before,
         cleanup_started_at, cleanup_attempts, delete_opstamp,
         delete_task_created_at, created_at, updated_at)
      SELECT ${revision("c000", "i")}, 'case_law', '${GENERATION}',
        ${entity("i")}, 2, lpad(to_hex(i), 64, 'c'), '${INDEX_ID}',
        'cleanup_committed', '2026-08-01'::timestamptz,
        '2026-08-01'::timestamptz, '2026-08-01'::timestamptz,
        ('2026-08-01'::timestamptz + (i || ' seconds')::interval), 1, i,
        '2026-08-01'::timestamptz, '2026-08-01'::timestamptz,
        '2026-08-01'::timestamptz
      FROM generate_series(${first}, ${first + count - 1}) AS i
    `),
  );
};

// timeout: seeds and vacuums thousands of rows in PGlite, with no signal to await.
test("the unsettled-delete hold gauge walks the settlement queue's index within its bound", async () => {
  await seedServed({
    first: 1,
    count: CONVERGED,
    waiting: true,
    queuedAt: null,
  });
  await seedCommitted(1, CASE_LAW_UNSETTLED_DELETE_SCAN_CAP + 200);
  await analyze();
  const gauge = await explain(() =>
    caseLawUnsettledDeleteHoldsQuery(GENERATION),
  );
  const text = gauge.lines.join("\n");
  expect(text).not.toContain("Seq Scan");
  expect(text).toContain("corpus_index_projection_intents_settlement_next_idx");
  const walked = gauge.lines
    .filter((line) =>
      line.includes("corpus_index_projection_intents_settlement_next_idx"),
    )
    .map((line) => Number(/actual [^)]*rows=(\d+)/u.exec(line)?.[1]));
  expect(Math.max(...walked)).toBeLessThanOrEqual(
    CASE_LAW_UNSETTLED_DELETE_SCAN_CAP + 1,
  );
  // Past the bound the count is unknown, and is reported so.
  const counted = await db.execute<{ index_id: string; count: number | null }>(
    caseLawUnsettledDeleteHoldsQuery(GENERATION),
  );
  expect(counted.rows).toEqual([
    expect.objectContaining({ index_id: INDEX_ID, count: null }),
  ]);
}, 600_000);
