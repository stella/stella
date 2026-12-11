import { panic } from "better-result";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import type { Transaction } from "@/api/db/root";
import { corpusIndexGenerations } from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import { corpusProjectionReservationQueue } from "@/api/lib/db/aggregate-lock/corpus-projection";
import { enrolledCorpusIndexGroupContracts } from "@/api/lib/legal-search/corpus-index-group-contract";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
  corpusIndexRevisionRetrieval,
  type CorpusRevisionRetrieval,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { repairAppliedCorpusProjectionDriftTx } from "@/api/lib/legal-search/corpus-index-projection-census-store";
import { planLines } from "@/api/tests/helpers/explain-plan";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const INDEX_ID = "case_law_v5_cs_sk";
const GENERATION = "case_law_v5";
/** Converged entities: in the table, out of the pending queue. */
const CONVERGED = 2500;
/** Pending entities an in-flight lease already owns, oldest in the queue. */
const IN_FLIGHT = 100;
/** Pending entities whose every earlier revision has settled. */
const RESERVABLE = 400;
const LIMIT = 64;
const ELIGIBILITY_AT = new Date("2026-09-01T00:00:00.000Z");

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

beforeEach(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
});

afterEach(async () => {
  await client.close();
});

const entity = (offset: string) =>
  `('00000000-0000-4000-8000-' || lpad(to_hex(${offset}), 12, '0'))::uuid`;

/** Deterministic id of the `depth`-th settled revision of entity `offset`. */
const settledRevision = (offset: string, depth: string) =>
  `('00000000-0000-4000-a00' || to_hex(${depth}) || '-' || lpad(to_hex(${offset}), 12, '0'))::uuid`;

/**
 * Append one settled revision per entity. Settled revisions are never deleted,
 * so this history is the term that grows without bound as a generation is
 * re-projected.
 */
const appendSettledHistory = async (depth: number): Promise<void> => {
  await db.execute(
    sql.raw(`
      INSERT INTO corpus_index_projection_intents
        (id, family, generation, entity_id, epoch, fingerprint, index_id, status,
         expected_document_count, append_started_at, append_committed_at,
         append_publish_barrier_at, cleanup_not_before, cleanup_started_at,
         delete_opstamp, delete_task_created_at, settled_at, created_at,
         updated_at)
      SELECT
        ${settledRevision("i", String(depth))},
        'case_law', '${GENERATION}', ${entity("i")}, ${depth},
        lpad(to_hex(i), 64, '0'), '${INDEX_ID}', 'settled', 3,
        '2026-07-01'::timestamptz, '2026-07-01'::timestamptz,
        '2026-07-01'::timestamptz, '2026-07-01'::timestamptz,
        '2026-07-01'::timestamptz, 1, '2026-07-01'::timestamptz,
        '2026-07-01'::timestamptz, '2026-07-01'::timestamptz,
        '2026-07-01'::timestamptz
      FROM generate_series(1, ${CONVERGED + IN_FLIGHT + RESERVABLE}) AS i
    `),
  );
  await db.execute(sql.raw("VACUUM ANALYZE corpus_index_projection_intents"));
};

const seed = async (historyDepth: number): Promise<void> => {
  await db.insert(corpusIndexGenerations).values({
    family: "case_law",
    generation: GENERATION,
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(
      CORPUS_INDEX_MANIFESTS.case_law_v5,
    ),
    status: "building",
  });
  for (let depth = 1; depth <= historyDepth; depth += 1) {
    await appendSettledHistory(depth);
  }
  const liveEpoch = historyDepth + 1;

  // Converged: the applied revision equals the desired one, so the pending
  // queue never sees these rows.
  await db.execute(
    sql.raw(`
      INSERT INTO corpus_index_projection_intents
        (id, family, generation, entity_id, epoch, fingerprint, index_id, status,
         expected_document_count, append_started_at, append_committed_at,
         applied_at, created_at, updated_at)
      SELECT
        ('00000000-0000-4000-9000-' || lpad(to_hex(i), 12, '0'))::uuid,
        'case_law', '${GENERATION}', ${entity("i")}, ${liveEpoch},
        lpad(to_hex(i), 64, '0'), '${INDEX_ID}', 'applied', 3,
        '2026-08-01'::timestamptz, '2026-08-01'::timestamptz,
        '2026-08-01'::timestamptz, '2026-08-01'::timestamptz,
        '2026-08-01'::timestamptz
      FROM generate_series(1, ${CONVERGED}) AS i
    `),
  );
  await db.execute(
    sql.raw(`
      INSERT INTO corpus_index_projection_states
        (family, generation, entity_id, desired_action, desired_epoch,
         desired_fingerprint, desired_index_id, work_status, applied_action,
         applied_epoch, applied_revision, applied_fingerprint, applied_index_id,
         applied_at, created_at, updated_at)
      SELECT
        'case_law', '${GENERATION}', ${entity("i")}, 'upsert', ${liveEpoch},
        lpad(to_hex(i), 64, '0'), '${INDEX_ID}', 'eligible', 'upsert',
        ${liveEpoch}, ('00000000-0000-4000-9000-' || lpad(to_hex(i), 12, '0'))::uuid,
        lpad(to_hex(i), 64, '0'), '${INDEX_ID}',
        '2026-08-01'::timestamptz, '2026-08-01'::timestamptz,
        '2026-08-01'::timestamptz
      FROM generate_series(1, ${CONVERGED}) AS i
    `),
  );

  // In flight: pending, and an unexpired lease already owns the revision. The
  // lease is not a row lock, so every reservation walks these again.
  await db.execute(
    sql.raw(`
      INSERT INTO corpus_index_projection_intents
        (id, family, generation, entity_id, epoch, fingerprint, index_id, status,
         lease_token, lease_expires_at, created_at, updated_at)
      SELECT
        ('00000000-0000-4000-c000-' || lpad(to_hex(i), 12, '0'))::uuid,
        'case_law', '${GENERATION}', ${entity(`i + ${CONVERGED}`)},
        ${liveEpoch}, lpad(to_hex(i), 64, 'a'), '${INDEX_ID}', 'reserved',
        gen_random_uuid(), '2026-09-02'::timestamptz,
        '2026-08-30'::timestamptz, '2026-08-30'::timestamptz
      FROM generate_series(1, ${IN_FLIGHT}) AS i
    `),
  );
  await db.execute(
    sql.raw(`
      INSERT INTO corpus_index_projection_states
        (family, generation, entity_id, desired_action, desired_epoch,
         desired_fingerprint, desired_index_id, work_status, created_at, updated_at)
      SELECT
        'case_law', '${GENERATION}', ${entity(`i + ${CONVERGED}`)}, 'upsert',
        ${liveEpoch}, lpad(to_hex(i), 64, 'a'), '${INDEX_ID}', 'eligible',
        '2026-08-01'::timestamptz,
        ('2026-08-10'::timestamptz + (i || ' seconds')::interval)
      FROM generate_series(1, ${IN_FLIGHT}) AS i
    `),
  );

  // Reservable: the desired epoch moved on and every earlier revision settled.
  await db.execute(
    sql.raw(`
      INSERT INTO corpus_index_projection_states
        (family, generation, entity_id, desired_action, desired_epoch,
         desired_fingerprint, desired_index_id, work_status, applied_action,
         applied_epoch, applied_revision, applied_fingerprint, applied_index_id,
         applied_at, created_at, updated_at)
      SELECT
        'case_law', '${GENERATION}', ${entity(`i + ${CONVERGED + IN_FLIGHT}`)},
        'upsert', ${liveEpoch}, lpad(to_hex(i), 64, 'b'), '${INDEX_ID}',
        'eligible', 'upsert', ${historyDepth},
        ${settledRevision(`i + ${CONVERGED + IN_FLIGHT}`, String(historyDepth))},
        lpad(to_hex(i + ${CONVERGED + IN_FLIGHT}), 64, '0'), '${INDEX_ID}',
        '2026-08-01'::timestamptz, '2026-08-01'::timestamptz,
        ('2026-08-20'::timestamptz + (i || ' seconds')::interval)
      FROM generate_series(1, ${RESERVABLE}) AS i
    `),
  );
  await db.execute(sql.raw("VACUUM ANALYZE corpus_index_projection_states"));
};

/**
 * Replacements still waiting on their old revision, older than anything the
 * queue can take.
 */
const seedWaitingReplacements = async (
  count: number,
  firstOffset: number,
): Promise<void> => {
  await db.execute(
    sql.raw(`
      INSERT INTO corpus_index_projection_intents
        (id, family, generation, entity_id, epoch, fingerprint, index_id, status,
         expected_document_count, append_started_at, append_committed_at,
         applied_at, created_at, updated_at)
      SELECT
        ('00000000-0000-4000-d000-' || lpad(to_hex(i), 12, '0'))::uuid,
        'case_law', '${GENERATION}', ${entity("i")}, 1,
        lpad(to_hex(i), 64, 'c'), '${INDEX_ID}', 'applied', 3,
        '2026-07-01'::timestamptz, '2026-07-01'::timestamptz,
        '2026-07-01'::timestamptz, '2026-07-01'::timestamptz,
        '2026-07-01'::timestamptz
      FROM generate_series(${firstOffset}, ${firstOffset + count - 1}) AS i
    `),
  );
  await db.execute(
    sql.raw(`
      INSERT INTO corpus_index_projection_states
        (family, generation, entity_id, desired_action, desired_epoch,
         desired_fingerprint, desired_index_id, work_status, applied_action,
         applied_epoch, applied_revision, applied_fingerprint, applied_index_id,
         applied_at, created_at, updated_at)
      SELECT
        'case_law', '${GENERATION}', ${entity("i")}, 'upsert', 2,
        lpad(to_hex(i), 64, 'd'), '${INDEX_ID}', 'eligible', 'upsert', 1,
        ('00000000-0000-4000-d000-' || lpad(to_hex(i), 12, '0'))::uuid,
        lpad(to_hex(i), 64, 'c'), '${INDEX_ID}',
        '2026-07-01'::timestamptz, '2026-07-01'::timestamptz,
        ('2026-07-15'::timestamptz + (i || ' seconds')::interval)
      FROM generate_series(${firstOffset}, ${firstOffset + count - 1}) AS i
    `),
  );
  await db.execute(sql.raw("VACUUM ANALYZE corpus_index_projection_states"));
  await db.execute(sql.raw("VACUUM ANALYZE corpus_index_projection_intents"));
};

type ReservationPlan = {
  lines: string[];
  reservedRows: number;
  buffers: number;
};

const planText = ({ lines }: ReservationPlan): string => lines.join("\n");

const indentOf = (line: string): number =>
  line.length - line.trimStart().length;

/** The intents scan node and the detail lines PostgreSQL nests under it. */
const intentProbe = ({ lines }: ReservationPlan): string => {
  const start = lines.findIndex((line) =>
    line.includes("on corpus_index_projection_intents"),
  );
  if (start === -1) {
    return panic(`No intents scan in plan:\n${lines.join("\n")}`);
  }
  const depth = indentOf(lines[start] ?? "");
  const end = lines.findIndex(
    (line, index) => index > start && indentOf(line) <= depth,
  );
  return lines.slice(start, end === -1 ? undefined : end).join("\n");
};

const explainReservation = async (
  scopedIndexId: string | null = null,
  eligibilityAt: Date = ELIGIBILITY_AT,
  revisionRetrieval: CorpusRevisionRetrieval = corpusIndexRevisionRetrieval(
    CORPUS_INDEX_MANIFESTS[GENERATION],
  ),
): Promise<ReservationPlan> =>
  await db.transaction(async (transaction) => {
    const tx = asTestRaw<Transaction>(transaction);
    // A generation this small lets the planner hash the whole outstanding set
    // instead of probing it. Production reserves against a set too large for
    // that, so the guard pins the join to the shape that runs there and
    // measures what one probe costs.
    await tx.execute(sql`SET LOCAL enable_hashjoin = off`);
    await tx.execute(sql`SET LOCAL enable_mergejoin = off`);
    await tx.execute(sql`SET LOCAL enable_material = off`);
    const queue = corpusProjectionReservationQueue(tx, {
      family: "case_law",
      generation: GENERATION,
      revisionRetrieval,
      limit: LIMIT,
      eligibilityAt,
      scopedEntityIds: null,
      scopedIndexId,
      // The shape a generation takes before its enrolled groups are attested.
      excludedIndexIds: enrolledCorpusIndexGroupContracts(
        CORPUS_INDEX_MANIFESTS[GENERATION],
      ).map(({ indexId }) => indexId),
    });
    const lines = planLines(
      await tx.execute(
        sql`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) ${queue.getSQL()}`,
      ),
    );
    const plan = lines.join("\n");
    const reservedRows = Number(
      /^Limit .*rows=(\d+)/mu.exec(plan)?.[1] ?? Number.NaN,
    );
    const topBuffers = /^\s*Buffers: shared hit=(\d+)(?: read=(\d+))?/mu.exec(
      plan,
    );
    const buffers =
      Number(topBuffers?.[1] ?? Number.NaN) + Number(topBuffers?.[2] ?? 0);
    if (!Number.isFinite(reservedRows) || !Number.isFinite(buffers)) {
      return panic(`EXPLAIN output is not measurable:\n${plan}`);
    }
    return { lines, reservedRows, buffers };
  });

test("the reservation queue reads outstanding revisions, not revision history", async () => {
  await seed(2);
  const shallow = await explainReservation();
  expect(shallow.reservedRows).toBe(LIMIT);
  expect(planText(shallow)).not.toContain("Seq Scan");
  // The partial index answers the anti-join, so the probe never inspects,
  // and never fetches the heap for, a quiescent revision.
  expect(intentProbe(shallow)).toContain(
    "corpus_index_projection_intents_outstanding_idx",
  );
  expect(intentProbe(shallow)).not.toContain("Rows Removed by Filter");

  for (let depth = 3; depth <= 12; depth += 1) {
    await appendSettledHistory(depth);
  }
  const deep = await explainReservation();
  expect(deep.reservedRows).toBe(LIMIT);
  expect(planText(deep)).not.toContain("Seq Scan");
  expect(intentProbe(deep)).toContain(
    "corpus_index_projection_intents_outstanding_idx",
  );
  expect(intentProbe(deep)).not.toContain("Rows Removed by Filter");

  // Six times the settled history must not cost measurably more to skip.
  expect(deep.buffers).toBeLessThanOrEqual(Math.round(shallow.buffers * 1.25));
  // A generation whose hits carry their revision leaves revisions being
  // deleted out of the probe too, and the same partial index still answers
  // it: the statuses it excludes are a superset of the index's.
  const stored = await explainReservation(null, ELIGIBILITY_AT, {
    type: "stored",
    field: "projection_revision",
  });
  expect(stored.reservedRows).toBe(LIMIT);
  expect(planText(stored)).not.toContain("Seq Scan");
  expect(intentProbe(stored)).toContain(
    "corpus_index_projection_intents_outstanding_idx",
  );
  // Both probes, the holding revisions and the count of those being deleted,
  // read only the entity's outstanding revisions.
  expect(intentProbe(stored)).not.toMatch(/Rows Removed by Filter: [1-9]/u);
  // What remains is the in-flight prefix ahead of the reserved batch, not
  // anything either table accumulates.
  expect(deep.buffers / deep.reservedRows).toBeLessThanOrEqual(25);
}, 600_000);

// timeout: seeds and vacuums thousands of rows in PGlite, with no signal to await.
test("a replacement backlog costs the route's claim nothing", async () => {
  await seed(2);
  const firstWaiting = CONVERGED + IN_FLIGHT + RESERVABLE + 1;
  const WAITING = 500;
  await seedWaitingReplacements(WAITING, firstWaiting);
  const small = await explainReservation(INDEX_ID);
  expect(small.reservedRows).toBe(LIMIT);
  expect(planText(small)).toContain(
    "corpus_index_projection_states_append_route_idx",
  );
  expect(planText(small)).not.toContain("Seq Scan");

  // Ten times the backlog ahead of the queue, and the walk does not reach it.
  await seedWaitingReplacements(WAITING * 9, firstWaiting + WAITING);
  const large = await explainReservation(INDEX_ID);
  expect(large.reservedRows).toBe(LIMIT);
  expect(planText(large)).toContain(
    "corpus_index_projection_states_append_route_idx",
  );
  expect(large.buffers).toBeLessThanOrEqual(Math.round(small.buffers * 1.25));
  expect(large.buffers / large.reservedRows).toBeLessThanOrEqual(25);
}, 600_000);

const REPAIRED_AT = new Date("2026-08-05T00:00:00.000Z");
/** First appends queued just after the repairs, before anything else runs. */
const FIRST_APPENDS = 100;
const FIRST_APPEND_OFFSET = 10_000;
const REPAIR_BATCH = 100;

/** States a census repair stopped naming, their revisions back in cleanup. */
const repairConverged = async (first: number, count: number) => {
  for (let start = first; start < first + count; start += REPAIR_BATCH) {
    const revisions = Array.from(
      { length: Math.min(REPAIR_BATCH, first + count - start) },
      (_, index) =>
        toSafeId<"corpusIndexProjectionIntent">(
          `00000000-0000-4000-9000-${(start + index).toString(16).padStart(12, "0")}`,
        ),
    );
    // db-await-in-loop: one repair batch per transaction, as the census issues them
    await db.transaction(
      async (tx) =>
        await repairAppliedCorpusProjectionDriftTx(asTestRaw<Transaction>(tx), {
          family: "case_law",
          generation: GENERATION,
          indexId: INDEX_ID,
          revisions,
          testNow: REPAIRED_AT,
        }),
    );
  }
  await db.execute(sql.raw("VACUUM ANALYZE corpus_index_projection_states"));
};

const seedFirstAppends = async () => {
  await db.execute(
    sql.raw(`
      INSERT INTO corpus_index_projection_states
        (family, generation, entity_id, desired_action, desired_epoch,
         desired_fingerprint, desired_index_id, work_status, created_at, updated_at)
      SELECT
        'case_law', '${GENERATION}', ${entity(`i + ${FIRST_APPEND_OFFSET}`)},
        'upsert', 1, lpad(to_hex(i), 64, 'f'), '${INDEX_ID}', 'eligible',
        '2026-08-05'::timestamptz,
        ('2026-08-05T00:30:00Z'::timestamptz + (i || ' seconds')::interval)
      FROM generate_series(1, ${FIRST_APPENDS}) AS i
    `),
  );
  await db.execute(sql.raw("VACUUM ANALYZE corpus_index_projection_states"));
};

// timeout: seeds and vacuums thousands of rows in PGlite, with no signal to await.
test("states a repair stopped naming cost the route's claim nothing while their revisions settle", async () => {
  await seed(2);
  await seedFirstAppends();
  const eligibilityAt = new Date(REPAIRED_AT.getTime() + 60 * 60 * 1000);
  await repairConverged(1, 50);
  const small = await explainReservation(INDEX_ID, eligibilityAt);
  expect(small.reservedRows).toBe(LIMIT);
  expect(planText(small)).not.toContain("Seq Scan");

  // Ten times the repaired states ahead of the queue, and the walk does not
  // reach them before their retired revisions can have settled.
  await repairConverged(51, 450);
  const large = await explainReservation(INDEX_ID, eligibilityAt);
  expect(large.reservedRows).toBe(LIMIT);
  expect(large.buffers).toBeLessThanOrEqual(Math.round(small.buffers * 1.25));
  expect(large.buffers / large.reservedRows).toBeLessThanOrEqual(25);
}, 600_000);

// timeout: seeds and vacuums thousands of rows in PGlite, with no signal to await.
test("a stored-revision generation takes replacements of served copies from the queue at a flat cost", async () => {
  const stored: CorpusRevisionRetrieval = {
    type: "stored",
    field: "projection_revision",
  };
  await seed(2);
  const firstWaiting = CONVERGED + IN_FLIGHT + RESERVABLE + 1;
  const REPLACEMENTS = 500;
  await seedWaitingReplacements(REPLACEMENTS, firstWaiting);
  const small = await explainReservation(INDEX_ID, ELIGIBILITY_AT, stored);
  expect(small.reservedRows).toBe(LIMIT);
  expect(planText(small)).not.toContain("Seq Scan");
  // The walk reads a needs-work index in queue order (by route where the
  // planner finds it narrower): replacements of a served copy are work the
  // gate admits, not a backlog it has to cross.
  expect(planText(small)).toMatch(
    /corpus_index_projection_states_pending(?:_route)?_idx/u,
  );

  // Ten times the replacements queued, and the claim costs the same.
  await seedWaitingReplacements(REPLACEMENTS * 9, firstWaiting + REPLACEMENTS);
  const large = await explainReservation(INDEX_ID, ELIGIBILITY_AT, stored);
  expect(large.reservedRows).toBe(LIMIT);
  expect(planText(large)).not.toContain("Seq Scan");
  expect(large.buffers).toBeLessThanOrEqual(Math.round(small.buffers * 1.25));
  expect(large.buffers / large.reservedRows).toBeLessThanOrEqual(25);
}, 600_000);
