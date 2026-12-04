import { describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";

import { databaseRelations } from "@/api/db/database-relations";
import {
  caseLawCompletenessCensus,
  caseLawCoverageSlices,
  caseLawSources,
} from "@/api/db/schema";
import { createDatabase } from "@/api/db/sql-client";
import { loadAdapterByKey } from "@/api/handlers/case-law/ingestion/adapters/adapter-registry-lazy";
import { createSafeId } from "@/api/lib/branded-types";
import {
  currentCensusSourceScopes,
  readCompletenessCensusQuery,
} from "@/api/lib/case-law/completeness-census";
import {
  publicationMonthKey,
  publicationRange,
} from "@/api/lib/case-law/publication-ranges";
import { withMigratedRolePrivilegeCensus } from "@/api/tests/helpers/role-privilege-census-fixture";
import { capturedStatementQuery } from "@/api/tests/query-perf/statement-measurement";
import {
  explainRoot,
  scanOccurrences,
} from "@/api/tests/query-plans/plan-walker";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

describe.skipIf(!enabled)("census query plans", () => {
  // timeout: the fixture applies the full migration history once for the proof query.
  test("split publication ranges satisfy a month only when every leaf has proof", async () => {
    await withMigratedRolePrivilegeCensus(async (client) => {
      const db = createDatabase({ client, relations: databaseRelations });
      const id = createSafeId<"caseLawSource">();
      const month = publicationMonthKey("2024-02");
      const scope = { first: month, last: month, expectedSlices: 1 };
      const observedAt = new Date("2024-03-01T00:00:00Z");
      await db.insert(caseLawSources).values({
        id,
        adapterKey: "split-census-fixture",
        name: "Split census",
      });
      await db.insert(caseLawCoverageSlices).values(
        [month, `${month}-last`].map((slice) => ({
          sourceId: id,
          slice: `${slice}:split`,
          walkError: "split",
        })),
      );
      const observation = (slice: string, count: number) => ({
        sourceId: id,
        slice,
        year: 2024,
        outcome: "publisher-count" as const,
        scopeExtent: "full-publisher" as const,
        publisherCount: count,
        publisherStatedCount: count,
        enumeratedCount: count,
        storedCount: count,
        textCount: count,
        observedAt,
        scopeFirst: month,
        scopeLast: month,
        expectedSlices: 1,
        evidenceRef: "split-census-fixture",
      });
      const days = publicationRange(`${month}-last`).children;
      await db
        .insert(caseLawCompletenessCensus)
        .values([
          observation(month, 99),
          observation(`${month}-first`, 1),
          observation(`${month}-last`, 55),
          ...days.slice(1).map((slice) => observation(slice, 1)),
        ]);
      expect(
        (await readCompletenessCensusQuery(db, [{ id, scope }])).has(id),
      ).toBe(false);
      await db
        .insert(caseLawCompletenessCensus)
        .values(observation(days[0] ?? "missing", 1));
      expect(
        (await readCompletenessCensusQuery(db, [{ id, scope }])).get(id),
      ).toMatchObject({
        verdict: "complete",
        measuredSlices: 1,
        expectedSlices: 1,
        publisher: 15,
        stored: 15,
        withText: 15,
        years: [{ year: 2024, basis: "publication" }],
      });
      await db
        .update(caseLawCompletenessCensus)
        .set({ storedCount: 0, textCount: 0 })
        .where(
          and(
            eq(caseLawCompletenessCensus.sourceId, id),
            eq(caseLawCompletenessCensus.slice, days[0] ?? "missing"),
          ),
        );
      expect(
        (await readCompletenessCensusQuery(db, [{ id, scope }])).get(id),
      ).toMatchObject({
        verdict: "incomplete",
        worstSlices: [{ slice: "2024-02", year: 2024, basis: "publication" }],
      });
    });
  }, 120_000);

  // timeout: the fixture applies the complete migration chain to a fresh PostgreSQL cluster.
  test("each registered source retains an indexed range on a fresh census", async () => {
    await withMigratedRolePrivilegeCensus(async (client) => {
      const queries: { text: string; params: unknown[] }[] = [];
      const db = createDatabase({
        client,
        relations: databaseRelations,
        logger: {
          logQuery: (text, params) => {
            if (text.startsWith("select ")) {
              queries.push({ text, params });
            }
          },
        },
      });
      const sources = await currentCensusSourceScopes({
        sources: [
          ADAPTER_KEYS.CZ_NS,
          ADAPTER_KEYS.CZ_NSS,
          ADAPTER_KEYS.CZ_US,
          ADAPTER_KEYS.SK_COURTS,
          ADAPTER_KEYS.PL_COURTS,
          ADAPTER_KEYS.HU_BHGY,
        ].map((adapterKey) => ({
          id: createSafeId<"caseLawSource">(),
          adapterKey,
        })),
        now: new Date(Date.UTC(2026, 9, 31)),
        loadAdapter: loadAdapterByKey,
      });
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL ROLE stella`);
        expect(await readCompletenessCensusQuery(tx, sources)).toEqual(
          new Map(),
        );
        expect(queries).toHaveLength(3);
        for (const query of [...queries]) {
          // db-await-in-loop: inspect each of the three aggregate statements independently.
          const root = explainRoot(
            await tx.execute(
              sql`EXPLAIN (FORMAT JSON) ${capturedStatementQuery(query)}`,
            ),
          );
          const scans = scanOccurrences(root).filter(
            ({ relation }) => relation === "case_law_completeness_census",
          );
          expect(scans.length).toBeGreaterThan(0);
          expect(
            scans.every(({ nodeType }) => nodeType.includes("Index")),
          ).toBe(true);
        }
      });
    });
  }, 120_000);
});
