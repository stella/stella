import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { legislationSources } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { LegislationReadTransaction } from "@/api/lib/legislation-public-read-db";
import { planLines } from "@/api/tests/helpers/explain-plan";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

import { corpusActLinksQuery } from "./corpus-act-links";

const WORKS = 1000;
const VERSIONS_PER_WORK = 8;
const SEED_TIMEOUT_MS = 60_000;

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

// timeout: builds the PGlite schema, then seeds and analyzes 8,000 versions.
beforeAll(
  async () => {
    client = await createTestPglite();
    db = drizzle({ client });
    const sourceId = createSafeId<"legislationSource">();
    await db
      .insert(legislationSources)
      .values({ id: sourceId, adapterKey: "plan", name: "plan" });
    await db.execute(sql`
      INSERT INTO legislation_documents
        (id, source_id, eli, title, country, language, version_valid_from)
      SELECT gen_random_uuid(), ${sourceId}::uuid,
        'https://www.e-sbirka.cz/eli/cz/sb/2090/' || work,
        'Invented act ' || work, 'CZE', 'cs',
        DATE '2090-01-01' + version * 365
      FROM generate_series(1, ${WORKS}::int) AS work,
        generate_series(1, ${VERSIONS_PER_WORK}::int) AS version
    `);
    await db.execute(sql`ANALYZE legislation_documents`);
    await db.execute(sql`ANALYZE legislation_sources`);
  },
  { timeout: SEED_TIMEOUT_MS },
);

afterAll(async () => {
  await client.close();
});

test("the links of a section seek each act by its address", async () => {
  const requested = [12, 34, 56].map((number) => ({
    country: "CZE",
    eli: `https://www.e-sbirka.cz/eli/cz/sb/2090/${String(number)}`,
    citedOn: "2091-06-01",
  }));
  const plan = await withPublicLawReaderRole(db, async (roleTx) => {
    const tx = asTestRaw<LegislationReadTransaction>(roleTx);
    return planLines(
      await roleTx.execute(
        sql`EXPLAIN (COSTS OFF) ${corpusActLinksQuery(tx, requested).getSQL()}`,
      ),
    ).join("\n");
  });
  expect(plan).toMatch(
    /(?:Bitmap Index Scan on|Index (?:Only )?Scan using) legislation_documents_eli\w*_idx/u,
  );
  expect(plan).not.toContain("Seq Scan on legislation_documents");
});
