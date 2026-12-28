import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";

import { section51StatuteAst } from "@stll/legal-ast/fixtures/cz-262-2006-section-51";

import {
  caseLawFtsConfigs,
  legislationDocuments,
  legislationFacetCounts,
  legislationSearchDocuments,
  legislationWorkNames,
} from "@/api/db/schema";
import { resetLocalCaseLawConfigForTesting } from "@/api/lib/case-law/local-case-law-config";
import { readNamedLegislationWorks } from "@/api/lib/legal-search/legislation-work-names";
import type { LegislationReadTransaction } from "@/api/lib/legislation-public-read-db";
import { actProvisionsReaderFor } from "@/api/lib/library/act-provisions";
import { executeRowsScopedDb } from "@/api/tests/helpers/pglite-rows-scoped-db";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

import {
  SECTION_51_VERSION_DATE,
  seedLegislation,
  SYNTHETIC_PROCEDURE_ACT_VERSIONS,
} from "./seed-legislation";

const VIEWER_ROWS = 4;
const SEEDED_ROWS = VIEWER_ROWS + SYNTHETIC_PROCEDURE_ACT_VERSIONS.length;

// Measured p95: 16.5 s; this must run and replay the real Postgres seed.
test("local seeding creates searchable Czech statute versions and converges on replay", async () => {
  const client = await createTestPglite();
  const db = drizzle({ client });
  await db
    .insert(caseLawFtsConfigs)
    .values({ language: "cs", regconfig: "simple", useUnaccent: false })
    .onConflictDoUpdate({
      target: caseLawFtsConfigs.language,
      set: { regconfig: "simple", useUnaccent: false },
    });
  resetLocalCaseLawConfigForTesting(db);
  const scopedDb = executeRowsScopedDb(
    async (run) => await db.transaction(run),
  );
  try {
    await seedLegislation(scopedDb);
    await seedLegislation(scopedDb);
    const rows = await db.select().from(legislationDocuments);
    expect(rows).toHaveLength(SEEDED_ROWS);
    expect(new Set(rows.map(({ eli }) => eli))).toEqual(
      new Set([
        "https://www.e-sbirka.cz/eli/cz/sb/2012/89",
        "https://www.e-sbirka.cz/eli/cz/sb/2006/262",
        "https://www.e-sbirka.cz/eli/cz/sb/2024/998",
      ]),
    );
    for (const eli of new Set(rows.map((row) => row.eli))) {
      const versions = rows.filter((row) => row.eli === eli);
      expect(
        new Set(versions.map(({ versionValidFrom }) => versionValidFrom)),
      ).toEqual(
        new Set(
          {
            "https://www.e-sbirka.cz/eli/cz/sb/2006/262": [
              "2020-01-01",
              SECTION_51_VERSION_DATE,
            ],
            "https://www.e-sbirka.cz/eli/cz/sb/2024/998":
              SYNTHETIC_PROCEDURE_ACT_VERSIONS,
          }[eli] ?? ["2020-01-01", "2024-01-01"],
        ),
      );
      expect(
        versions.every(
          ({ publisherExpressionId, slug }) =>
            publisherExpressionId !== null && slug !== null,
        ),
      ).toBe(true);
    }
    const currentWorkVersion = rows.find(
      ({ eli, versionValidFrom }) =>
        eli === "https://www.e-sbirka.cz/eli/cz/sb/2006/262" &&
        versionValidFrom === SECTION_51_VERSION_DATE,
    );
    const historicalWorkVersion = rows.find(
      ({ eli, versionValidFrom }) =>
        eli === "https://www.e-sbirka.cz/eli/cz/sb/2006/262" &&
        versionValidFrom === "2020-01-01",
    );
    expect(currentWorkVersion?.documentAst).toEqual(section51StatuteAst);
    expect(currentWorkVersion?.effectiveDate).toBe(SECTION_51_VERSION_DATE);
    expect(currentWorkVersion?.fulltext).toBe(
      section51StatuteAst.blocks.map(({ plainText }) => plainText).join("\n\n"),
    );
    expect(historicalWorkVersion?.versionValidTo).toBe(SECTION_51_VERSION_DATE);
    expect(await db.select().from(legislationSearchDocuments)).toHaveLength(
      SEEDED_ROWS,
    );
    const named = await scopedDb(async (tx) =>
      readNamedLegislationWorks(tx, { query: "89/2012", country: "CZE" }),
    );
    expect(named).toHaveLength(1);
    expect(named.at(0)?.eli).toBe("https://www.e-sbirka.cz/eli/cz/sb/2012/89");
    // A citation finds a seeded act under the address it is stored by.
    const provisions = await actProvisionsReaderFor(
      async (read) =>
        await withPublicLawReaderRole(
          db,
          async (tx) => await read(asTestRaw<LegislationReadTransaction>(tx)),
        ),
    )({
      eli: "https://www.e-sbirka.cz/eli/cz/sb/2024/998",
      jurisdiction: "CZE",
      citedOn: "2023-06-30",
    });
    const cited = provisions.unwrap();
    const anchors =
      cited.type === "provisions" ? cited.anchors : new Set<string>();
    expect(anchors.has("par_2-odst_1")).toBe(true);
    expect(anchors.has("par_3")).toBe(false);
    expect(
      (await db.select().from(legislationWorkNames)).length,
    ).toBeGreaterThanOrEqual(4);
    expect(await db.select().from(legislationFacetCounts)).toEqual([
      expect.objectContaining({
        country: "CZE",
        works: 3,
        documentType: "zákon",
      }),
    ]);
  } finally {
    resetLocalCaseLawConfigForTesting();
    await client.close();
  }
}, 35_000);
