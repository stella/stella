import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { caseLawCourtWeights } from "@/api/db/schema";
import { COURT_WEIGHT_SEED } from "@/api/handlers/case-law/court-weight-seed";
import { COURT_WEIGHT_UPSERT_CONFLICT } from "@/api/lib/case-law/case-law-config-store";
import { createTestPglite } from "@/api/tests/pglite-test-db";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

const CZE_ROWS = COURT_WEIGHT_SEED.filter((row) => row.country === "CZE");

const upsert = async (rows: typeof CZE_ROWS) =>
  await db
    .insert(caseLawCourtWeights)
    .values([...rows])
    .onConflictDoUpdate(COURT_WEIGHT_UPSERT_CONFLICT);

const storedCze = async () =>
  (
    await db
      .select({
        courtPattern: caseLawCourtWeights.courtPattern,
        instance: caseLawCourtWeights.instance,
        tier: caseLawCourtWeights.tier,
        tierLabel: caseLawCourtWeights.tierLabel,
        weight: caseLawCourtWeights.weight,
      })
      .from(caseLawCourtWeights)
      .where(eq(caseLawCourtWeights.country, "CZE"))
  ).toSorted((left, right) =>
    `${left.courtPattern}:${left.instance ?? ""}` <
    `${right.courtPattern}:${right.instance ?? ""}`
      ? -1
      : 1,
  );

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
});

afterAll(async () => {
  await client.close();
});

test("the court weight upsert keeps one row per country, pattern and instance", async () => {
  // Not vacuous: the CZE declaration holds a pattern with a row for each
  // instance and one for any instance.
  expect(CZE_ROWS.some((row) => row.instance === null)).toBe(true);
  expect(CZE_ROWS.some((row) => row.instance !== null)).toBe(true);

  await upsert(CZE_ROWS);
  // The second run re-ranks every row, the row for any instance included.
  // Tiers run 1 to 4, so `5 - tier` moves every one and stays in range.
  const reranked = CZE_ROWS.map((row) => ({
    ...row,
    tier: 5 - row.tier,
    tierLabel: `${row.tierLabel}-again`,
    weight: row.weight + 1,
  }));
  await upsert(reranked);

  expect(await storedCze()).toEqual(
    reranked
      .map(({ courtPattern, instance, tier, tierLabel, weight }) => ({
        courtPattern,
        instance,
        tier,
        tierLabel,
        weight,
      }))
      .toSorted((left, right) =>
        `${left.courtPattern}:${left.instance ?? ""}` <
        `${right.courtPattern}:${right.instance ?? ""}`
          ? -1
          : 1,
      ),
  );
});
