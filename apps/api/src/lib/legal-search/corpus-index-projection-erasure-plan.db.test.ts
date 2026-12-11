import { panic } from "better-result";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";

import {
  corpusIndexGenerations,
  corpusIndexProjectionStates,
} from "@/api/db/schema";
import {
  corpusProjectionQueryOnlyReplacementClaimQuery,
  corpusProjectionQueryOnlyReplacementIndexIdsQuery,
} from "@/api/lib/db/aggregate-lock/corpus-projection";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  corpusProjectionErasureClaimQuery,
  corpusProjectionErasureRevisionsQuery,
} from "@/api/lib/legal-search/corpus-index-projection-erasure-store";
import { isRecord } from "@/api/lib/type-guards";
import { planLines } from "@/api/tests/helpers/explain-plan";
import {
  testTransaction,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";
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
    const tx = testTransaction(transaction);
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
 * states name, `backlog` per desired index, beside a converged population
 * that shares every column but the epochs. Queue positions interleave the
 * indexes, so the alphabetically first index's head is not the oldest. The
 * first index's `blocked` oldest states are blocked.
 */
const seedReplacementBacklog = async ({
  indexes,
  backlog,
  blocked,
}: {
  indexes: readonly string[];
  backlog: number;
  blocked: number;
}): Promise<void> => {
  await db.insert(corpusIndexGenerations).values({
    family: "case_law",
    generation: ERASING,
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(
      CORPUS_INDEX_MANIFESTS.case_law_v5,
    ),
    status: "building",
  });
  const total = backlog * indexes.length;
  const revision = (offset: string) =>
    `('00000000-0000-4000-9000-' || lpad(to_hex(${offset}), 12, '0'))::uuid`;
  const indexOf = `(ARRAY['${indexes.join("','")}'])[1 + (i % ${String(indexes.length)})]`;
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
      AND desired_index_id = '${indexes[0] ?? ""}'
      AND entity_id IN (
        SELECT entity_id FROM corpus_index_projection_states
        WHERE generation = '${ERASING}'
          AND desired_index_id = '${indexes[0] ?? ""}'
          AND desired_epoch = 2
        ORDER BY updated_at, entity_id
        LIMIT ${String(blocked)}
      )
  `),
  );
  await db.execute(sql.raw("VACUUM ANALYZE corpus_index_projection_states"));
  await db.execute(sql.raw("VACUUM ANALYZE corpus_index_projection_intents"));
};

/** One erasure turn's claim, as the retirement runs it. */
const claimReplacements = async (
  indexes: readonly string[],
  limit: number,
): Promise<{ entityId: string; indexId: string }[]> =>
  db.transaction(async (transaction) => {
    const tx = testTransaction(transaction);
    const claimed = await tx.execute(
      corpusProjectionQueryOnlyReplacementClaimQuery(tx, {
        family: "case_law",
        generation: ERASING,
        desiredIndexIds: indexes,
        limit,
        scopedEntityIds: null,
      }),
    );
    const entityIds = executedRows(claimed).map((row) =>
      isRecord(row) && typeof row["entityId"] === "string"
        ? row["entityId"]
        : panic("Replacement claim returned a malformed row"),
    );
    const owners = await tx
      .select({
        entityId: corpusIndexProjectionStates.entityId,
        indexId: corpusIndexProjectionStates.desiredIndexId,
      })
      .from(corpusIndexProjectionStates)
      .where(
        and(
          eq(corpusIndexProjectionStates.generation, ERASING),
          inArray(corpusIndexProjectionStates.entityId, entityIds),
        ),
      );
    return owners.map(({ entityId, indexId }) => ({
      entityId,
      indexId: indexId ?? panic("Claimed state has no desired index"),
    }));
  });

/** What the retirement does to a claimed state: it stops naming its copy. */
const unnameClaimed = async (entityIds: readonly string[]): Promise<void> => {
  await db
    .update(corpusIndexProjectionStates)
    .set({
      appliedAction: null,
      appliedEpoch: null,
      appliedRevision: null,
      appliedFingerprint: null,
      appliedIndexId: null,
      appliedAt: null,
    })
    .where(
      and(
        eq(corpusIndexProjectionStates.generation, ERASING),
        inArray(corpusIndexProjectionStates.entityId, [...entityIds]),
      ),
    );
};

const claimsPerIndex = (
  claimed: readonly { indexId: string }[],
): Map<string, number> =>
  new Map(
    [...Map.groupBy(claimed, ({ indexId }) => indexId)].map(
      ([indexId, rows]) => [indexId, rows.length],
    ),
  );

test("the replacement claim walks one desired index in order and stops at the limit, never sorting the backlog", async () => {
  await seedReplacementBacklog({
    indexes: REPLACEMENT_INDEXES,
    backlog: REPLACEMENT_BACKLOG,
    blocked: BLOCKED_REPLACEMENTS,
  });
  const plans = await db.transaction(async (transaction) => {
    const tx = testTransaction(transaction);
    const explain = async (statement: SQL) =>
      planLines(
        await tx.execute(
          sql`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) ${statement}`,
        ),
      ).join("\n");
    return {
      ids: await explain(
        corpusProjectionQueryOnlyReplacementIndexIdsQuery({
          family: "case_law",
          generation: ERASING,
        }),
      ),
      claim: await explain(
        corpusProjectionQueryOnlyReplacementClaimQuery(tx, {
          family: "case_law",
          generation: ERASING,
          desiredIndexIds: REPLACEMENT_INDEXES,
          limit: LIMIT,
          scopedEntityIds: null,
        }),
      ),
    };
  });
  // Each index's walk takes its share, in index order, and stops.
  expect(/^Limit .*rows=(\d+)/mu.exec(plans.claim)?.[1]).toBe(String(LIMIT));
  expect(plans.claim).toContain(
    "corpus_index_projection_states_replacement_route_idx",
  );
  expect(plans.claim).toContain(
    `rows=${String(LIMIT / REPLACEMENT_INDEXES.length)}.00 loops=${String(REPLACEMENT_INDEXES.length)}`,
  );
  expect(plans.claim).not.toContain("Seq Scan");
  // The one sort ranks one head per index, never the backlog.
  const sorts = plans.claim
    .split("\n")
    .filter((line) => /^\s*(?:->\s+)?Sort \(/u.test(line));
  expect(sorts).toHaveLength(1);
  expect(sorts[0]).toContain(
    `rows=${String(REPLACEMENT_INDEXES.length)}.00 loops=1)`,
  );
  expect(plans.claim).not.toContain("corpus_index_projection_states_pkey");
  // The blocked head of the first index is read and passed over by the head
  // that ranks the index and by the walk that claims from it: the cost of
  // blocked states staying in the index.
  expect(plans.claim).toContain(
    `Rows Removed by Filter: ${String(BLOCKED_REPLACEMENTS / REPLACEMENT_INDEXES.length)}`,
  );
  // One probe per distinct index id, never the backlog.
  expect(plans.ids).toContain(
    "corpus_index_projection_states_replacement_route_idx",
  );
  expect(plans.ids).not.toContain("Seq Scan");
  expect(plans.ids).not.toContain("Sort");
});

/** More desired indexes than a rounded-up share could reach under the limit. */
const MANY_INDEXES = [
  "case_law_v5_aut",
  "case_law_v5_cze",
  "case_law_v5_deu",
  "case_law_v5_pol",
  "case_law_v5_svk",
] as const;

test("the replacement claim gives every desired index its floor share and fills the limit exactly", async () => {
  await seedReplacementBacklog({
    indexes: MANY_INDEXES,
    backlog: 20,
    blocked: 0,
  });
  // A share of ceil(8 / 5) = 2 per index in id order would give the first
  // four all 8 rows and the last none.
  const limit = 8;
  const claimed = await claimReplacements(MANY_INDEXES, limit);
  expect(claimed).toHaveLength(limit);
  const perIndex = claimsPerIndex(claimed);
  const floorShare = Math.floor(limit / MANY_INDEXES.length);
  for (const indexId of MANY_INDEXES) {
    expect(perIndex.get(indexId) ?? 0).toBeGreaterThanOrEqual(floorShare);
    expect(perIndex.get(indexId) ?? 0).toBeLessThanOrEqual(floorShare + 1);
  }
  // The remainder goes to the indexes whose head waited longest. Queue
  // positions interleave, so the heads are, oldest first, the indexes at
  // positions 1, 2, 3, 4 and then 0.
  expect(
    MANY_INDEXES.filter((indexId) => perIndex.get(indexId) === floorShare + 1),
  ).toEqual([MANY_INDEXES[1], MANY_INDEXES[2], MANY_INDEXES[3]]);
});

test("a replacement limit below the number of desired indexes serves each index in turn", async () => {
  await seedReplacementBacklog({
    indexes: MANY_INDEXES,
    backlog: 20,
    blocked: 0,
  });
  const limit = 2;
  /** One turn: claim, then retire what it took, as the erasure turn does. */
  const turn = async (): Promise<string[]> => {
    const claimed = await claimReplacements(MANY_INDEXES, limit);
    expect(claimed).toHaveLength(limit);
    await unnameClaimed(claimed.map(({ entityId }) => entityId));
    return claimed.map(({ indexId }) => indexId).toSorted();
  };
  const served = [await turn(), await turn(), await turn()];
  // One row each to the two oldest heads per turn. A served head leaves the
  // backlog and the next head of its index is younger than every other
  // index's head, so within ceil(5 / 2) turns every index is served.
  expect(served).toEqual([
    [MANY_INDEXES[1], MANY_INDEXES[2]],
    [MANY_INDEXES[3], MANY_INDEXES[4]],
    [MANY_INDEXES[0], MANY_INDEXES[1]],
  ]);
  expect(new Set(served.flat())).toEqual(new Set(MANY_INDEXES));
});

test("the erasure claim writes its desired action as a literal", async () => {
  const { params, sql: text } = await transactionScopedDb(db)(
    async (tx) =>
      await Promise.resolve(
        corpusProjectionErasureClaimQuery(tx, {
          family: "case_law",
          generation: ERASING,
          limit: LIMIT,
          scopedEntityIds: null,
        }).toSQL(),
      ),
  );

  // A bound action would leave the planner nothing to prove the partial
  // index's predicate from once the statement plans generically, and the
  // claim would fall back to reading the table.
  expect(text).toContain("'erase'");
  expect(params).not.toContain("erase");
});

/** Retired revisions each owed entity carries outside the producing statuses. */
const HISTORY = 200;
/** The claimed batch the revisions read fences: one call's entities. */
const FENCED = 96;

const sqlLiteral = (value: unknown): string => {
  if (typeof value === "string") {
    return `'${value.replaceAll("'", "''")}'`;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return panic(`Unexpected probe parameter: ${String(value)}`);
};

// timeout: seeds and vacuums tens of thousands of rows in PGlite, with no signal to await.
test("the erasure revisions read stays on a history-free partial index under a generic plan", async () => {
  await seedGeneration(ERASING, PENDING_ERASURES);
  const firstOwed = APPEND_ENTITIES + APPLIED_ERASURES + 1;
  // Every owed entity: one applied revision the erasure must fence, behind a
  // history of retired revisions it must never read, about as deep as a hot
  // production entity's.
  await db.execute(
    sql.raw(`
    INSERT INTO corpus_index_projection_intents
      (id, family, generation, entity_id, epoch, fingerprint, index_id, status,
       expected_document_count, append_started_at, append_committed_at,
       applied_at, created_at, updated_at)
    SELECT
      ('00000000-0000-4000-9000-' || lpad(to_hex(i), 12, '0'))::uuid,
      'case_law', '${ERASING}', ${entity("i")}, 1, lpad(to_hex(i), 64, '0'),
      '${INDEX_ID}', 'applied', 3, '2026-08-01'::timestamptz,
      '2026-08-01'::timestamptz, '2026-08-01'::timestamptz,
      '2026-08-01'::timestamptz, '2026-08-01'::timestamptz
    FROM generate_series(${firstOwed}, ${firstOwed + PENDING_ERASURES - 1}) AS i
  `),
  );
  await db.execute(
    sql.raw(`
    INSERT INTO corpus_index_projection_intents
      (id, family, generation, entity_id, epoch, fingerprint, index_id, status,
       cancelled_at, created_at, updated_at)
    SELECT
      ('00000000-0000-4000-a' || lpad(to_hex(h), 3, '0') || '-' || lpad(to_hex(i), 12, '0'))::uuid,
      'case_law', '${ERASING}', ${entity("i")}, 1, lpad(to_hex(i), 64, 'e'),
      '${INDEX_ID}', 'cancelled', '2026-07-01'::timestamptz,
      '2026-07-01'::timestamptz, '2026-07-01'::timestamptz
    FROM generate_series(${firstOwed}, ${firstOwed + PENDING_ERASURES - 1}) AS i,
      generate_series(1, ${HISTORY}) AS h
  `),
  );
  await db.execute(sql.raw("VACUUM ANALYZE corpus_index_projection_intents"));
  const entityIds = Array.from({ length: FENCED }, (_, index) => {
    const hex = (firstOwed + index).toString(16).padStart(12, "0");
    return `00000000-0000-4000-8000-${hex}`;
  });

  const { params, sql: text } = new PgDialect().sqlToQuery(
    await transactionScopedDb(db)(
      async (tx) =>
        await Promise.resolve(
          corpusProjectionErasureRevisionsQuery(tx, {
            family: "case_law",
            generation: ERASING,
            entityIds,
            limit: 1000,
          }).getSQL(),
        ),
    ),
  );
  // The statuses are the index's own literals, not parameters.
  expect(text).toContain(
    "IN ('reserved','append_started','append_committed','applied')",
  );
  expect(params).not.toContain("applied");

  // A pooled prepared statement may run its generic plan, chosen once
  // without the parameters' values: that plan must still prove a partial
  // index that leaves the history out and read the fenced revisions alone.
  await client.exec("BEGIN");
  try {
    await client.exec("SET LOCAL plan_cache_mode = force_generic_plan");
    await client.exec(`PREPARE erasure_revisions AS ${text}`);
    const plan = planLines(
      await client.query(
        `EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) EXECUTE erasure_revisions(${params.map(sqlLiteral).join(", ")})`,
      ),
    ).join("\n");
    // Either partial index keyed by entity that leaves the retired history
    // out serves the read; the planner picks between them by size.
    expect(plan).toMatch(
      /Index Scan (?:using|on) corpus_index_projection_intents_(?:append_epoch_uidx|outstanding_idx)\b/u,
    );
    expect(plan).not.toContain("corpus_index_projection_intents_entity_idx");
    expect(plan).not.toContain("corpus_index_projection_intents_identity_uidx");
    expect(plan).not.toContain("Seq Scan on corpus_index_projection_intents");
    const fenced = Number(
      /^Limit .*rows=(\d+)/mu.exec(plan)?.[1] ?? Number.NaN,
    );
    expect(fenced).toBe(FENCED);
    // Pages read stay with the fenced revisions, not the history behind them:
    // the history alone spans more pages than this.
    const topBuffers = /^\s*Buffers: shared hit=(\d+)(?: read=(\d+))?/mu.exec(
      plan,
    );
    const buffers =
      Number(topBuffers?.[1] ?? Number.NaN) + Number(topBuffers?.[2] ?? 0);
    expect(buffers).toBeLessThan(FENCED * 8);
  } finally {
    await client.exec("ROLLBACK");
  }
}, 600_000);
