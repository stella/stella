import { panic } from "better-result";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { type SQL, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import type { Transaction } from "@/api/db/root";
import { corpusIndexGenerations } from "@/api/db/schema";
import {
  corpusProjectionQueryOnlyReplacementClaimQuery,
  corpusProjectionQueryOnlyReplacementIndexIdsQuery,
} from "@/api/lib/db/aggregate-lock";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { corpusProjectionErasureClaimQuery } from "@/api/lib/legal-search/corpus-index-projection-erasure-store";
import { planLines } from "@/api/tests/helpers/explain-plan";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const INDEX_ID = "case_law_v5_cs_sk";
/** The generation that owes erasures. */
const ERASING = "case_law_v5";
/** A generation of the same size with no erasure outstanding. */
const QUIET = "case_law_v6";
/** Entities converged or in flight for an append: never claimed by erasure. */
const APPEND_ENTITIES = 4000;
/** Erasures already applied at the desired epoch: out of the claim. */
const APPLIED_ERASURES = 1000;
/** Erasures still owed, half never applied and half applied at an older epoch. */
const PENDING_ERASURES = 400;
const LIMIT = 64;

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

/** Distinct queue positions, so the claim's order is deterministic. */
const updatedAt = (offset: string) =>
  `('2026-08-20'::timestamptz + (${offset} || ' seconds')::interval)`;

const seedGeneration = async (
  generation: string,
  pendingErasures: number,
): Promise<void> => {
  await db.insert(corpusIndexGenerations).values({
    family: "case_law",
    generation,
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(
      CORPUS_INDEX_MANIFESTS.case_law_v5,
    ),
    status: "building",
  });
  // The append population. It dwarfs the erasures and shares every column the
  // claim filters on except the desired action.
  await db.execute(
    sql.raw(`
    INSERT INTO corpus_index_projection_states
      (family, generation, entity_id, desired_action, desired_epoch,
       desired_fingerprint, desired_index_id, work_status, created_at, updated_at)
    SELECT
      'case_law', '${generation}', ${entity("i")}, 'upsert', 1,
      lpad(to_hex(i), 64, '0'), '${INDEX_ID}', 'eligible',
      '2026-08-01'::timestamptz, ${updatedAt("i")}
    FROM generate_series(1, ${APPEND_ENTITIES}) AS i
  `),
  );
  // Erasures the projection already applied at the desired epoch. They keep
  // the erased desired action for as long as the generation lives, so only
  // the applied half of the predicate separates them from the claim.
  await db.execute(
    sql.raw(`
    INSERT INTO corpus_index_projection_states
      (family, generation, entity_id, desired_action, desired_epoch,
       work_status, applied_action, applied_epoch, applied_at, created_at,
       updated_at)
    SELECT
      'case_law', '${generation}', ${entity(`i + ${APPEND_ENTITIES}`)},
      'erase', 2, 'eligible', 'erase', 2, '2026-08-15'::timestamptz,
      '2026-08-01'::timestamptz, ${updatedAt(`i + ${APPEND_ENTITIES}`)}
    FROM generate_series(1, ${APPLIED_ERASURES}) AS i
  `),
  );
  if (pendingErasures === 0) {
    await db.execute(sql.raw("VACUUM ANALYZE corpus_index_projection_states"));
    return;
  }
  const neverApplied = Math.ceil(pendingErasures / 2);
  const offset = APPEND_ENTITIES + APPLIED_ERASURES;
  // Owed, and nothing applied yet.
  await db.execute(
    sql.raw(`
    INSERT INTO corpus_index_projection_states
      (family, generation, entity_id, desired_action, desired_epoch,
       work_status, created_at, updated_at)
    SELECT
      'case_law', '${generation}', ${entity(`i + ${offset}`)}, 'erase', 2,
      'eligible', '2026-08-01'::timestamptz, ${updatedAt(`i + ${offset}`)}
    FROM generate_series(1, ${neverApplied}) AS i
  `),
  );
  // Owed again: erased once, then the entity came back and was erased at a
  // later epoch. Only the epoch half of the predicate keeps these in.
  await db.execute(
    sql.raw(`
    INSERT INTO corpus_index_projection_states
      (family, generation, entity_id, desired_action, desired_epoch,
       work_status, applied_action, applied_epoch, applied_at, created_at,
       updated_at)
    SELECT
      'case_law', '${generation}',
      ${entity(`i + ${offset + neverApplied}`)}, 'erase', 3, 'eligible',
      'erase', 2, '2026-08-15'::timestamptz, '2026-08-01'::timestamptz,
      ${updatedAt(`i + ${offset + neverApplied}`)}
    FROM generate_series(1, ${pendingErasures - neverApplied}) AS i
  `),
  );
  await db.execute(sql.raw("VACUUM ANALYZE corpus_index_projection_states"));
};

type ClaimPlan = {
  buffers: number;
  claimedRows: number;
  plan: string;
};

const explainClaim = async (generation: string): Promise<ClaimPlan> =>
  await db.transaction(async (transaction) => {
    const tx = asTestRaw<Transaction>(transaction);
    const claim = corpusProjectionErasureClaimQuery(tx, {
      family: "case_law",
      generation,
      limit: LIMIT,
      scopedEntityIds: null,
    });
    const plan = planLines(
      await tx.execute(
        sql`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) ${claim.getSQL()}`,
      ),
    ).join("\n");
    const claimedRows = Number(
      /^Limit .*rows=(\d+)/mu.exec(plan)?.[1] ?? Number.NaN,
    );
    const topBuffers = /^\s*Buffers: shared hit=(\d+)(?: read=(\d+))?/mu.exec(
      plan,
    );
    const buffers =
      Number(topBuffers?.[1] ?? Number.NaN) + Number(topBuffers?.[2] ?? 0);
    if (!Number.isFinite(claimedRows) || !Number.isFinite(buffers)) {
      return panic(`EXPLAIN output is not measurable:\n${plan}`);
    }
    return { buffers, claimedRows, plan };
  });

test("the erasure claim reads pending erasures, not the projection table", async () => {
  await seedGeneration(ERASING, PENDING_ERASURES);
  await seedGeneration(QUIET, 0);

  const owed = await explainClaim(ERASING);
  expect(owed.claimedRows).toBe(LIMIT);
  expect(owed.plan).not.toContain("Seq Scan");
  expect(owed.plan).toContain(
    "corpus_index_projection_states_erase_pending_idx",
  );
  // The scan stops at the batch instead of sorting the generation, and every
  // row it reads is one the claim wants. The predicate stays on the node as a
  // recheck because the claim locks its rows; it removes nothing.
  expect(owed.plan).not.toContain("Rows Removed by Filter");
  expect(owed.plan).not.toContain("Sort");

  // A generation with nothing pending is the common case: every cycle of
  // every generation runs this claim. It must cost a probe, not a table.
  const quiet = await explainClaim(QUIET);
  expect(quiet.claimedRows).toBe(0);
  expect(quiet.plan).not.toContain("Seq Scan");
  expect(quiet.plan).toContain(
    "corpus_index_projection_states_erase_pending_idx",
  );
  expect(quiet.buffers).toBeLessThanOrEqual(owed.buffers);
  expect(quiet.buffers).toBeLessThanOrEqual(20);
}, 600_000);

/** Each desired index's replacement backlog: states moved past their copy. */
const REPLACEMENT_BACKLOG = 1000;
/** Blocked states at the head of one index's queue: still in the index. */
const BLOCKED_REPLACEMENTS = 200;
const REPLACEMENT_INDEXES = ["case_law_v5_cze", "case_law_v5_svk"] as const;

/**
 * A query_only generation whose desired upserts moved past the copies their
 * states name, in two desired indexes, beside a converged population that
 * shares every column but the epochs. The first index's oldest states are
 * blocked.
 */
const seedReplacementBacklog = async (): Promise<void> => {
  await db.insert(corpusIndexGenerations).values({
    family: "case_law",
    generation: ERASING,
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(
      CORPUS_INDEX_MANIFESTS.case_law_v5,
    ),
    status: "building",
  });
  const total = REPLACEMENT_BACKLOG * REPLACEMENT_INDEXES.length;
  const revision = (offset: string) =>
    `('00000000-0000-4000-9000-' || lpad(to_hex(${offset}), 12, '0'))::uuid`;
  const indexOf = `(ARRAY['${REPLACEMENT_INDEXES.join("','")}'])[1 + (i % ${REPLACEMENT_INDEXES.length})]`;
  await db.execute(
    sql.raw(`
    INSERT INTO corpus_index_projection_intents
      (id, family, generation, entity_id, epoch, fingerprint, index_id,
       status, expected_document_count, append_started_at,
       append_committed_at, append_publish_barrier_at, applied_at,
       created_at, updated_at)
    SELECT
      ${revision("i")}, 'case_law', '${ERASING}', ${entity("i")}, 1,
      lpad(to_hex(i), 64, '0'), ${indexOf}, 'applied', 1,
      '2026-08-01'::timestamptz, '2026-08-01'::timestamptz,
      '2026-08-01'::timestamptz, '2026-08-01'::timestamptz,
      '2026-08-01'::timestamptz, '2026-08-01'::timestamptz
    FROM generate_series(1, ${2 * total}) AS i
  `),
  );
  // The first half moved past its copy (desired epoch 2 over applied 1); the
  // second half is converged and stays out of the index.
  await db.execute(
    sql.raw(`
    INSERT INTO corpus_index_projection_states
      (family, generation, entity_id, desired_action, desired_epoch,
       desired_fingerprint, desired_index_id, work_status, applied_action,
       applied_epoch, applied_revision, applied_fingerprint, applied_index_id,
       applied_at, created_at, updated_at)
    SELECT
      'case_law', '${ERASING}', ${entity("i")}, 'upsert',
      CASE WHEN i <= ${total} THEN 2 ELSE 1 END,
      lpad(to_hex(i + 1), 64, '0'), ${indexOf}, 'eligible', 'upsert', 1,
      ${revision("i")}, lpad(to_hex(i), 64, '0'), ${indexOf},
      '2026-08-01'::timestamptz, '2026-08-01'::timestamptz, ${updatedAt("i")}
    FROM generate_series(1, ${2 * total}) AS i
  `),
  );
  // The first index's oldest states are blocked: they keep their place in
  // the partial index and in its order.
  await db.execute(
    sql.raw(`
    UPDATE corpus_index_projection_states
    SET work_status = 'blocked', failure_attempts = 1,
        last_failure_kind = 'canonical_invalid',
        last_failure_message = 'quarantined'
    WHERE generation = '${ERASING}'
      AND desired_index_id = '${REPLACEMENT_INDEXES[0]}'
      AND entity_id IN (
        SELECT entity_id FROM corpus_index_projection_states
        WHERE generation = '${ERASING}'
          AND desired_index_id = '${REPLACEMENT_INDEXES[0]}'
          AND desired_epoch = 2
        ORDER BY updated_at, entity_id
        LIMIT ${BLOCKED_REPLACEMENTS}
      )
  `),
  );
  await db.execute(sql.raw("VACUUM ANALYZE corpus_index_projection_states"));
  await db.execute(sql.raw("VACUUM ANALYZE corpus_index_projection_intents"));
};

test("the replacement claim walks one desired index in order and stops at the limit, never sorting the backlog", async () => {
  await seedReplacementBacklog();
  const plans = await db.transaction(async (transaction) => {
    const tx = asTestRaw<Transaction>(transaction);
    const explain = async (statement: SQL) =>
      planLines(
        await tx.execute(
          sql`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) ${statement}`,
        ),
      ).join("\n");
    const claims = new Map<string, string>();
    for (const desiredIndexId of REPLACEMENT_INDEXES) {
      claims.set(
        desiredIndexId,
        // db-await-in-loop: one plan per desired index, on one connection
        await explain(
          corpusProjectionQueryOnlyReplacementClaimQuery(tx, {
            family: "case_law",
            generation: ERASING,
            desiredIndexId,
            limit: LIMIT,
            scopedEntityIds: null,
          }).getSQL(),
        ),
      );
    }
    return {
      ids: await explain(
        corpusProjectionQueryOnlyReplacementIndexIdsQuery({
          family: "case_law",
          generation: ERASING,
        }),
      ),
      claims,
    };
  });
  const claimPlan = (desiredIndexId: string) =>
    plans.claims.get(desiredIndexId) ?? panic("No plan for the index");
  for (const desiredIndexId of REPLACEMENT_INDEXES) {
    const plan = claimPlan(desiredIndexId);
    expect(/^Limit .*rows=(\d+)/mu.exec(plan)?.[1]).toBe(String(LIMIT));
    expect(plan).toContain(
      "corpus_index_projection_states_replacement_route_idx",
    );
    expect(plan).not.toContain("Seq Scan");
    expect(plan).not.toContain("Sort");
    expect(plan).not.toContain("corpus_index_projection_states_pkey");
  }
  // The blocked head is read and passed over, once per claim: the cost of
  // blocked states staying in the index.
  expect(claimPlan(REPLACEMENT_INDEXES[0])).toContain(
    `Rows Removed by Filter: ${String(BLOCKED_REPLACEMENTS)}`,
  );
  expect(claimPlan(REPLACEMENT_INDEXES[1])).not.toContain(
    "Rows Removed by Filter",
  );
  // One probe per distinct index id, never the backlog.
  expect(plans.ids).toContain(
    "corpus_index_projection_states_replacement_route_idx",
  );
  expect(plans.ids).not.toContain("Seq Scan");
  expect(plans.ids).not.toContain("Sort");
});

test("the erasure claim writes its desired action as a literal", async () => {
  const { params, sql: text } = corpusProjectionErasureClaimQuery(
    asTestRaw<Transaction>(db),
    {
      family: "case_law",
      generation: ERASING,
      limit: LIMIT,
      scopedEntityIds: null,
    },
  ).toSQL();

  // A bound action would leave the planner nothing to prove the partial
  // index's predicate from once the statement plans generically, and the
  // claim would fall back to reading the table.
  expect(text).toContain("'erase'");
  expect(params).not.toContain("erase");
});
