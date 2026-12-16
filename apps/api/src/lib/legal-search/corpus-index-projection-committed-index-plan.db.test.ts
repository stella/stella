import { panic } from "better-result";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { type SQL, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import type { Transaction } from "@/api/db/root";
import { corpusIndexGenerations } from "@/api/db/schema";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  corpusProjectionCommittedOnIndexQuery,
  corpusProjectionNextCommittedIndexQuery,
} from "@/api/lib/legal-search/corpus-index-projection-store";
import { planLines } from "@/api/tests/helpers/explain-plan";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const GENERATION = "case_law_v5";
/** Routes of the generation; only the last holds committed revisions. */
const INDEX_IDS = ["case_law_v5_cs_cz", "case_law_v5_cs_sk", "case_law_v5_hu"];
const COMMITTED_INDEX_ID = "case_law_v5_hu";
const COMMITTED = 40;
/** Settled history per route, the term that grows as a generation re-projects. */
const SETTLED = 3000;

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

/** Deterministic id: `prefix` names the batch, `offset` the row in it. */
const uuid = (prefix: string, offset: string) =>
  `('00000000-0000-4000-${prefix}-' || lpad(to_hex(${offset}), 12, '0'))::uuid`;

/** `count` settled revisions on every route, in batch `prefix`. */
const seedSettled = async (prefix: string, count: number) => {
  await Promise.all(
    INDEX_IDS.map(async (indexId, route) => {
      const batch = `${prefix}${String(route)}`;
      await db.execute(
        sql.raw(`
          INSERT INTO corpus_index_projection_intents
            (id, family, generation, entity_id, epoch, fingerprint, index_id, status,
             expected_document_count, append_started_at, append_committed_at,
             append_publish_barrier_at, cleanup_not_before, cleanup_started_at,
             delete_opstamp, delete_task_created_at, settled_at, created_at,
             updated_at)
          SELECT
            ${uuid(batch, "i")}, 'case_law', '${GENERATION}', ${uuid(batch, "i")}, 1,
            lpad(to_hex(i), 64, '0'), '${indexId}', 'settled', 3,
            '2026-07-01'::timestamptz, '2026-07-01'::timestamptz,
            '2026-07-01'::timestamptz, '2026-07-01'::timestamptz,
            '2026-07-01'::timestamptz, 1, '2026-07-01'::timestamptz,
            '2026-07-01'::timestamptz, '2026-07-01'::timestamptz,
            '2026-07-01'::timestamptz
          FROM generate_series(1, ${count}) AS i
        `),
      );
    }),
  );
};

const seedCommitted = async () => {
  await db.execute(
    sql.raw(`
      INSERT INTO corpus_index_projection_intents
        (id, family, generation, entity_id, epoch, fingerprint, index_id, status,
         expected_document_count, append_started_at, append_committed_at,
         append_publish_barrier_at, created_at, updated_at)
      SELECT
        ${uuid("c000", "i")}, 'case_law', '${GENERATION}', ${uuid("c000", "i")}, 1,
        lpad(to_hex(i), 64, '0'), '${COMMITTED_INDEX_ID}', 'append_committed', 3,
        '2026-08-01'::timestamptz, '2026-08-01'::timestamptz,
        '2026-08-01'::timestamptz, '2026-08-01'::timestamptz,
        '2026-08-01'::timestamptz
      FROM generate_series(1, ${COMMITTED}) AS i
    `),
  );
};

const analyze = async () => {
  await db.execute(sql.raw("VACUUM ANALYZE corpus_index_projection_intents"));
};

type Plan = { text: string; rows: number; buffers: number };

const explain = async (query: (tx: Transaction) => SQL): Promise<Plan> =>
  await db.transaction(async (transaction) => {
    const tx = testTransaction(transaction);
    // A table this small lets the planner scan where production, with
    // millions of settled rows, probes the partial index; pin that shape.
    await tx.execute(sql`SET LOCAL enable_seqscan = off`);
    await tx.execute(sql`SET LOCAL enable_bitmapscan = off`);
    const text = planLines(
      await tx.execute(sql`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) ${query(tx)}`),
    ).join("\n");
    const rows = Number(/actual (?:time=\S+ )?rows=(\d+)/u.exec(text)?.[1]);
    const topBuffers = /^\s*Buffers: shared hit=(\d+)(?: read=(\d+))?/mu.exec(
      text,
    );
    const buffers =
      Number(topBuffers?.[1] ?? Number.NaN) + Number(topBuffers?.[2] ?? 0);
    if (!Number.isFinite(rows) || !Number.isFinite(buffers)) {
      return panic(`EXPLAIN output is not measurable:\n${text}`);
    }
    return { text, rows, buffers };
  });

const routeProbe = (indexId: string) => (tx: Transaction) =>
  corpusProjectionCommittedOnIndexQuery(tx, {
    family: "case_law",
    generation: GENERATION,
    indexId,
    entityIds: null,
  }).getSQL();

const walkStep = (after: string | null) => (tx: Transaction) =>
  corpusProjectionNextCommittedIndexQuery(tx, {
    family: "case_law",
    generation: GENERATION,
    after,
  }).getSQL();

/** A probe of a partial index over committed revisions, never the history. */
const expectCommittedProbe = (plan: Plan) => {
  expect(plan.text).not.toContain("Seq Scan");
  expect(plan.text).toMatch(
    /Index (?:Only )?Scan using corpus_index_projection_intents_(?:proof|route_in_flight)_idx/u,
  );
};

// timeout: seeds and vacuums thousands of rows in PGlite, with no signal to await.
test("the drain's committed-index reads probe the committed revisions alone, however long the settled history", async () => {
  await seedSettled("a00", SETTLED);
  await seedCommitted();
  await analyze();
  const probes = [
    { name: "held route", query: routeProbe(COMMITTED_INDEX_ID), rows: 1 },
    { name: "empty route", query: routeProbe("case_law_v5_cs_cz"), rows: 0 },
    { name: "walk start", query: walkStep(null), rows: 1 },
    {
      name: "walk past the last",
      query: walkStep(COMMITTED_INDEX_ID),
      rows: 0,
    },
  ];
  const explainAll = async () =>
    await Promise.all(
      probes.map(async ({ name, query }) => ({
        name,
        plan: await explain(query),
      })),
    );
  const small = await explainAll();
  expect(small.map(({ name, plan }) => ({ name, rows: plan.rows }))).toEqual(
    probes.map(({ name, rows }) => ({ name, rows })),
  );
  for (const { plan } of small) {
    expectCommittedProbe(plan);
  }

  // Ten times the settled history costs no probe anything.
  await seedSettled("b00", 9 * SETTLED);
  await analyze();
  const large = await explainAll();
  for (const { plan } of large) {
    expectCommittedProbe(plan);
  }
  expect(
    large.map(({ name, plan }) => ({ name, buffers: plan.buffers })),
  ).toEqual(small.map(({ name, plan }) => ({ name, buffers: plan.buffers })));
}, 600_000);
