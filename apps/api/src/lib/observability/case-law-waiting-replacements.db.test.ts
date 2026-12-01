/**
 * The waiting-replacement gauge reads every active generation: the serving
 * one, a building one nobody reads yet, and not a retiring one. A replacement
 * waits while the revision its state names is still `applied`.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import "@/api/tests/setup-env";

import type { Transaction } from "@/api/db/root";
import { corpusIndexGenerations } from "@/api/db/schema";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { readCaseLawFreshnessReportTx } from "@/api/lib/observability/case-law-freshness-metrics";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const GENERATIONS = [
  { generation: "case_law_v7", status: "serving", block: "a007", waiting: 3 },
  { generation: "case_law_v10", status: "building", block: "a010", waiting: 5 },
  { generation: "case_law_v8", status: "retiring", block: "a008", waiting: 2 },
] as const;
const DAY_SECONDS = 24 * 60 * 60;

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

/**
 * `count` decisions whose state names an applied copy at epoch 1 and wants
 * epoch 2, last written `daysAgo + i` hours later than `daysAgo` days ago.
 */
const seedWaiting = async ({
  generation,
  block,
  count,
  daysAgo,
}: {
  generation: string;
  block: string;
  count: number;
  daysAgo: number;
}): Promise<void> => {
  const indexId = `${generation}_pol`;
  const entity = `('00000000-0000-4000-${block}-' || lpad(to_hex(i), 12, '0'))::uuid`;
  const revision = `('00000000-0000-4000-${block}-ffff' || lpad(to_hex(i), 8, '0'))::uuid`;
  const series = `generate_series(1, ${String(count)}) AS i`;
  await db.execute(
    sql.raw(`
      INSERT INTO corpus_index_projection_intents
        (id, family, generation, entity_id, epoch, fingerprint, index_id,
         status, expected_document_count, append_started_at,
         append_committed_at, append_publish_barrier_at, applied_at,
         created_at, updated_at)
      SELECT ${revision}, 'case_law', '${generation}', ${entity}, 1,
        lpad('1', 64, '0'), '${indexId}', 'applied', 1, '2026-08-01',
        '2026-08-01', '2026-08-01', '2026-08-01', '2026-08-01', '2026-08-01'
      FROM ${series}
    `),
  );
  await db.execute(
    sql.raw(`
      INSERT INTO corpus_index_projection_states
        (family, generation, entity_id, desired_action, desired_epoch,
         desired_fingerprint, desired_index_id, work_status, applied_action,
         applied_epoch, applied_revision, applied_fingerprint,
         applied_index_id, applied_at, created_at, updated_at)
      SELECT 'case_law', '${generation}', ${entity}, 'upsert', 2,
        lpad('2', 64, '0'), '${indexId}', 'eligible', 'upsert', 1,
        ${revision}, lpad('1', 64, '0'), '${indexId}', '2026-08-01',
        '2026-08-01',
        clock_timestamp() - ${String(daysAgo)} * INTERVAL '1 day' + i * INTERVAL '1 hour'
      FROM ${series}
    `),
  );
};

// timeout: creates a PGlite database and seeds it, with no signal to await.
beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  await db.insert(corpusIndexGenerations).values(
    GENERATIONS.map(({ generation, status }) => ({
      family: "case_law" as const,
      generation,
      cluster: "q09" as const,
      manifestDigest: corpusIndexManifestDigest(
        CORPUS_INDEX_MANIFESTS[generation],
      ),
      status,
    })),
  );
  for (const { generation, block, waiting } of GENERATIONS) {
    // db-await-in-loop: one generation's fixture rows after another
    await seedWaiting({ generation, block, count: waiting, daysAgo: 9 });
  }
}, 120_000);

afterAll(async () => {
  await client.close();
});

test("every active generation reports its waiting replacements, a building one included", async () => {
  const report = await db.transaction(
    async (tx) =>
      await readCaseLawFreshnessReportTx(asTestRaw<Transaction>(tx)),
  );
  expect(
    report.waitingReplacements.map(({ generation, indexId, count }) => ({
      generation,
      indexId,
      count,
    })),
  ).toEqual([
    { generation: "case_law_v7", indexId: "case_law_v7_pol", count: 3 },
    { generation: "case_law_v10", indexId: "case_law_v10_pol", count: 5 },
  ]);
  // The oldest of each waits since its state was last written, nine days
  // ago plus an hour.
  for (const { oldestSeconds } of report.waitingReplacements) {
    expect(oldestSeconds).toBeGreaterThan(9 * DAY_SECONDS - 2 * 60 * 60);
    expect(oldestSeconds).toBeLessThan(9 * DAY_SECONDS);
  }
});
