import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { DECISION_LIST_SORTS } from "@stll/api-contract/search";

import { caseLawSources } from "@/api/db/schema";
import { listDecisionsPageQuery } from "@/api/handlers/case-law/decisions/list";
import { createSafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import { decisionTypeKeysOf } from "@/api/lib/case-law/decision-type-kind";
import { CASE_LAW_LISTED_DECISION_TYPE_DATE_INDEX } from "@/api/lib/case-law/redistribution-sql";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { planLines } from "@/api/tests/helpers/explain-plan";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

const DECISIONS = 6000;
const DB_TEST_TIMEOUT_MS = 120_000;
const sourceId = createSafeId<"caseLawSource">();

let client: PGlite;
let db: ReturnType<typeof drizzle>;

/**
 * A home country whose listable decisions are almost all one judgment
 * spelling, with a handful of a rare kind's spelling, and statistics from a
 * real ANALYZE, as production's own are.
 */
beforeAll(
  async () => {
    client = await createTestPglite();
    db = drizzle({ client });
    await db
      .insert(caseLawSources)
      .values([
        caseLawSourceRow({ adapterKey: "type-walk", id: sourceId, name: "t" }),
      ]);
    await db.execute(sql`
      INSERT INTO case_law_decisions
        (id, source_id, case_number, court, country, language,
         language_group_key, decision_type, decision_date)
      SELECT gen_random_uuid(), ${sourceId}::uuid, i || ' Cdo ' || i || '/2020',
        'Nejvyšší soud',
        CASE WHEN i % 4 = 0 THEN 'SVK' ELSE 'CZE' END, 'cs',
        CASE WHEN i % 4 = 1 THEN NULL ELSE 'group:' || (i / 3)::text END,
        CASE WHEN i % 1000 = 7 THEN 'Nález' WHEN i % 2 = 0 THEN 'Rozsudek' ELSE 'usnesení' END,
        CASE WHEN i % 5 = 4 THEN NULL ELSE DATE '2020-01-01' + (i % 97) END
      FROM generate_series(1, ${DECISIONS}::int) AS i
    `);
    await db.execute(sql`ANALYZE case_law_decisions`);
    await db.execute(sql`ANALYZE case_law_sources`);
  },
  DB_TEST_TIMEOUT_MS, // timeout: the test database installs the migrated schema and seeds the corpus once.
);

afterAll(async () => {
  await client.close();
});

const KINDS = [
  { name: "common", decisionType: "judgment" },
  { name: "rare", decisionType: "finding" },
] as const;

test.each(
  KINDS.flatMap((kind) =>
    DECISION_LIST_SORTS.map((sort) => [kind, sort] as const),
  ),
)(
  "a %o kind filter walks one ordered range of the type index per key, %s first",
  async ({ decisionType }, sort) => {
    const plan = await withPublicLawReaderRole(db, async (roleTx) => {
      // SAFETY: the role transaction supplies the select surface the read uses.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test handle stands in for a transaction
      const tx = roleTx as unknown as CaseLawPublicReadTransaction;
      const query = listDecisionsPageQuery({
        query: { country: "CZE", decisionType },
        sort,
        band: "dated",
        take: 21,
        position: undefined,
        tx,
      });
      return planLines(
        await roleTx.execute(sql`EXPLAIN (COSTS OFF) ${query.getSQL()}`),
      ).join("\n");
    });
    const keys = decisionTypeKeysOf(decisionType);
    const ranges = [
      ...plan.matchAll(
        new RegExp(
          `Index Scan(?: Backward)? using ${CASE_LAW_LISTED_DECISION_TYPE_DATE_INDEX} on case_law_decisions[^\\n]*\\n\\s+Index Cond: \\(\\(\\(country\\)::text = 'CZE'::text\\) AND \\(lower\\(\\(decision_type\\)::text\\) = '([^']+)'::text\\)`,
          "gu",
        ),
      ),
    ].map((match) => match[1]);
    // Every key of the kind is its own index range, and no leg walks the
    // country filtering types row by row.
    expect(ranges.toSorted()).toEqual(keys.toSorted());
    expect(plan).not.toContain("case_law_decisions_country_date_listed_idx");
    expect(plan).not.toContain("Seq Scan on case_law_decisions");
  },
  DB_TEST_TIMEOUT_MS, // timeout: each plan explains one range per key of the kind.
);
