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
  unknownCorpusProjectionAppendIndexQuery,
  unresolvedUnknownCorpusProjectionAppendPageQuery,
} from "@/api/lib/legal-search/corpus-index-projection-store";
import { planLines } from "@/api/tests/helpers/explain-plan";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const GENERATION = "case_law_v5";
const FIRST_INDEX = "case_law_v5_cs_sk";
/** Between the two: in the large run it holds only revisions before their barrier. */
const MIDDLE_INDEX = "case_law_v5_cze";
const SECOND_INDEX = "case_law_v5_eu";
/** Unknown ingest revisions per index: what the census reads. */
const UNKNOWN = 40;
/** Other revisions queued for a later cleanup, ahead of them in the queue. */
const QUEUED = 2000;
const LIMIT = 16;
const NOW = new Date("2026-08-01T00:00:00.500Z");
const INDEX_NAME = "corpus_index_projection_intents_unknown_ingest_idx";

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

const id = (group: string, prefix: string, offset: string) =>
  `('00000000-0000-${group}-${prefix}-' || lpad(to_hex(${offset}), 12, '0'))::uuid`;

/**
 * Cleanup-queued revisions of one index. `unknown` ones never committed and
 * were never tried: what the census resolves once past their barrier;
 * `early` ones are not past it yet, as an incident leaves them, and `due`
 * ones are past their cleanup instant with no claim taken yet. The others
 * committed and wait for their cleanup after the census's instant but before
 * every unknown one, so the cleanup queue's own index reaches them first.
 */
const seed = async ({
  indexId,
  prefix,
  first,
  count,
  unknown,
  timing = "resolvable",
}: {
  indexId: string;
  prefix: string;
  first: number;
  count: number;
  unknown: boolean;
  timing?: "resolvable" | "early" | "due";
}) => {
  // Barriers and cleanup instants relative to NOW: resolvable unknowns sit
  // inside the census window, early ones after NOW, due ones long past it.
  const barrier = {
    resolvable: unknown ? "2026-07-31T23:59:30Z" : "2026-07-01",
    early: "2026-08-01T00:01:00Z",
    due: "2026-07-01",
  }[timing];
  const cleanupFrom = {
    resolvable: unknown ? "2026-08-02" : "2026-08-01",
    early: "2026-08-02",
    due: "2026-07-15",
  }[timing];
  const committedAt = unknown
    ? "NULL::timestamptz"
    : "'2026-07-01'::timestamptz";
  await db.execute(
    sql.raw(`
      INSERT INTO corpus_index_projection_intents
        (id, family, generation, entity_id, epoch, fingerprint, index_id, status,
         expected_document_count, append_started_at, append_committed_at,
         append_publish_barrier_at, cleanup_not_before, last_error,
         created_at, updated_at)
      SELECT ${id("4000", prefix, "i")}, 'case_law', '${GENERATION}',
        ${id("4001", prefix, "i")}, 1, lpad(to_hex(i), 64, '0'), '${indexId}',
        'cleanup_pending', ${unknown ? "NULL" : "3"},
        '2026-07-01'::timestamptz, ${committedAt},
        '${barrier}'::timestamptz,
        ('${cleanupFrom}'::timestamptz + (i || ' seconds')::interval),
        ${unknown ? "'projection append lease expired with unknown outcome'" : "NULL"},
        '2026-07-01'::timestamptz, '2026-07-01'::timestamptz
      FROM generate_series(${first}, ${first + count - 1}) AS i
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
    // A table this small lets the planner sort where production walks the
    // index; pin the production shape.
    await tx.execute(sql`SET LOCAL enable_sort = off`);
    await tx.execute(sql`SET LOCAL enable_incremental_sort = off`);
    const text = planLines(
      await tx.execute(sql`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) ${query(tx)}`),
    ).join("\n");
    const rows = Number(/actual (?:time=\S+ )?rows=(\d+)/u.exec(text)?.[1]);
    const top = /^\s*Buffers: shared hit=(\d+)(?: read=(\d+))?/mu.exec(text);
    const buffers = Number(top?.[1] ?? Number.NaN) + Number(top?.[2] ?? 0);
    if (!Number.isFinite(rows) || !Number.isFinite(buffers)) {
      return panic(`EXPLAIN output is not measurable:\n${text}`);
    }
    return { text, rows, buffers };
  });

const options = {
  family: "case_law",
  generation: GENERATION,
  scopedEntityIds: null,
  now: NOW,
} as const;

const nextIndex = (after: string) => (tx: Transaction) =>
  unknownCorpusProjectionAppendIndexQuery(tx, {
    ...options,
    scopedIndexId: null,
    after,
  }).getSQL();

const page = (indexId: string, limit: number) => (tx: Transaction) =>
  unresolvedUnknownCorpusProjectionAppendPageQuery(tx, {
    ...options,
    indexId,
    limit,
  }).getSQL();

const measure = async () => ({
  next: await explain(nextIndex(FIRST_INDEX)),
  page: await explain(page(SECOND_INDEX, LIMIT)),
});

// timeout: seeds and vacuums thousands of rows in PGlite, with no signal to await.
test("the unknown-outcome census reads its own revisions, however long the cleanup queue", async () => {
  await seed({
    indexId: FIRST_INDEX,
    prefix: "a000",
    first: 1,
    count: QUEUED,
    unknown: false,
  });
  await seed({
    indexId: SECOND_INDEX,
    prefix: "b000",
    first: 1,
    count: QUEUED,
    unknown: false,
  });
  await seed({
    indexId: FIRST_INDEX,
    prefix: "c000",
    first: 1,
    count: UNKNOWN,
    unknown: true,
  });
  await seed({
    indexId: SECOND_INDEX,
    prefix: "d000",
    first: 1,
    count: UNKNOWN,
    unknown: true,
  });
  await analyze();
  const small = await measure();
  for (const { text } of [small.next, small.page]) {
    expect(text).not.toContain("Seq Scan");
    expect(text).not.toContain("Sort");
    expect(text).toContain(INDEX_NAME);
  }
  expect(small.next.rows).toBe(1);
  expect(small.page.rows).toBe(LIMIT);

  // Ten times the other queued revisions cost neither read anything.
  await seed({
    indexId: FIRST_INDEX,
    prefix: "a000",
    first: QUEUED + 1,
    count: 9 * QUEUED,
    unknown: false,
  });
  await seed({
    indexId: SECOND_INDEX,
    prefix: "b000",
    first: QUEUED + 1,
    count: 9 * QUEUED,
    unknown: false,
  });
  await analyze();
  const large = await measure();
  expect(large.next.rows).toBe(1);
  expect(large.page.rows).toBe(LIMIT);
  expect(large.next.buffers).toBeLessThanOrEqual(small.next.buffers);
  expect(large.page.buffers).toBeLessThanOrEqual(small.page.buffers);

  // Unknown revisions not yet past their barrier, as an incident leaves
  // them, and unknown ones past their cleanup instant that no claim has
  // taken yet: an index holding only those, and more around the second
  // index's page (the due ones before it in barrier order, the early ones
  // after it). The walk descends to the middle index, finds nothing to
  // resolve there in one page probe, and descends again; the page range
  // starts at the census window, so nothing reads them one by one.
  const seedEarly = async (first: number) => {
    for (const indexId of [MIDDLE_INDEX, SECOND_INDEX]) {
      for (const timing of ["early", "due"] as const) {
        await seed({
          indexId,
          prefix: `${indexId === MIDDLE_INDEX ? "e" : "f"}${timing === "early" ? "0" : "1"}00`,
          first,
          count: QUEUED,
          unknown: true,
          timing,
        });
      }
    }
    await analyze();
    return {
      ...(await measure()),
      probe: await explain(page(MIDDLE_INDEX, 1)),
      after: await explain(nextIndex(MIDDLE_INDEX)),
    };
  };
  const early = await seedEarly(1);
  const twice = await seedEarly(QUEUED + 1);
  for (const run of [early, twice]) {
    for (const { text } of [run.next, run.page, run.probe, run.after]) {
      expect(text).not.toContain("Seq Scan");
      expect(text).not.toContain("Sort");
      expect(text).toContain(INDEX_NAME);
    }
    expect(run.next.rows).toBe(1);
    expect(run.page.rows).toBe(LIMIT);
    expect(run.probe.rows).toBe(0);
    expect(run.after.rows).toBe(1);
  }
  // Doubling both may deepen the index by one level, which every descent
  // pays once; reading them one by one would cost thousands of pages.
  for (const read of ["next", "page", "probe", "after"] as const) {
    expect(twice[read].buffers).toBeLessThanOrEqual(early[read].buffers + 1);
  }
}, 600_000);
