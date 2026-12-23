import { PGlite } from "@electric-sql/pglite";
import { panic } from "better-result";
import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";

import { caseLawDecisions } from "@/api/db/schema";
import { legacyDocketRowsQuery } from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import { toSafeId } from "@/api/lib/branded-types";
import { FALLBACK_DECISION_NONUNIQUE_INDEXES } from "@/api/lib/case-law/fallback-decision-identity-index";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  explainRoot,
  indexedAccessPaths,
  scanOccurrences,
} from "@/api/tests/query-plans/plan-walker";

const SOURCE_ID = toSafeId<"caseLawSource">(
  "00000000-0000-7000-8000-000000000001",
);
const DOCKET_INDEX = "case_law_decisions_source_docket_cohort_idx";
const ROWS = 20_000;
const LONG_DOCKET_ROWS = 200;

// timeout: an embedded Postgres seeds and analyzes 20,000 rows.
test("a legacy row is looked for in one read of its docket's index range", async () => {
  const client = new PGlite();
  try {
    const columns = getTableConfig(caseLawDecisions).columns.map(
      (column) => `"${column.name}" ${column.getSQLType()}`,
    );
    await client.exec(
      `CREATE TABLE case_law_decisions (${columns.join(", ")})`,
    );
    const { createSql } =
      FALLBACK_DECISION_NONUNIQUE_INDEXES.find(
        ({ name }) => name === DOCKET_INDEX,
      ) ?? panic("The docket index must be declared");
    await client.exec(
      createSql.replace("CREATE INDEX CONCURRENTLY", "CREATE INDEX"),
    );
    const db = drizzle({ client });
    // One long docket among dockets of two; every second row has a publisher
    // id, and every fourth states an ECLI.
    await db.execute(sql`
      INSERT INTO case_law_decisions
        (id, source_id, language, case_number, source_document_id, ecli, source_url)
      SELECT gen_random_uuid(), ${SOURCE_ID}::uuid, 'cs',
        CASE WHEN i <= ${LONG_DOCKET_ROWS} THEN 'long' ELSE 'D/' || (i / 2) END,
        CASE WHEN i % 2 = 0 THEN 'document-' || i END,
        CASE WHEN i % 4 = 1 THEN 'ECLI:CZ:TEST:2020:' || i END,
        'https://publisher.test/' || i
      FROM generate_series(1, ${ROWS}) AS i
    `);
    await client.exec("VACUUM (ANALYZE) case_law_decisions");
    await db.transaction(async (rootTx) => {
      const tx = testTransaction(rootTx);
      const query = legacyDocketRowsQuery(tx, {
        comparesEcli: true,
        language: "cs",
        legacyCaseNumbers: ["long", "D/5000"],
        legacySourceUrls: ["https://publisher.test/199"],
        sourceId: SOURCE_ID,
      });
      const plan = explainRoot(
        await tx.execute(sql`EXPLAIN (ANALYZE, FORMAT JSON) ${query.getSQL()}`),
      );
      const scans = scanOccurrences(plan);
      const paths = indexedAccessPaths(plan, "case_law_decisions");
      expect(scans).toHaveLength(1);
      expect(paths).toHaveLength(1);
      const branches = paths.flatMap((path) => path.branches);
      expect(branches.map(({ indexName }) => indexName)).toEqual([
        DOCKET_INDEX,
      ]);
      for (const { indexCondition } of branches) {
        for (const column of ["source_id", "language", "case_number"]) {
          expect(indexCondition).toContain(column);
        }
      }
      // The long docket's ECLI rows, the row at the address, and the short
      // docket's one row without a publisher id if it states an ECLI.
      const rows = await query;
      expect(rows).toHaveLength(LONG_DOCKET_ROWS / 4 + 1 + 1);
      expect(rows.map(({ id }) => id)).toEqual(
        rows.map(({ id }) => id).toSorted(),
      );
    });
  } finally {
    await client.close();
  }
}, 60_000);
