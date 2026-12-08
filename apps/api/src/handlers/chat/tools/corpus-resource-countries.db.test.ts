import { describe, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";

import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import { corpusResourceCountries } from "@/api/handlers/chat/tools/corpus-resource-countries";
import type { SafeId } from "@/api/lib/branded-types";
import type { CorpusSourceDescriptor } from "@/api/lib/legal-search/corpus-source";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const RESTRICTED = {
  license: "restricted",
  attribution: null,
  allowsRedistribution: false,
  allowsDerivedAi: false,
} satisfies CorpusSourceDescriptor;
const OPEN_DATA = {
  ...RESTRICTED,
  license: "official-open-data",
  allowsRedistribution: true,
} satisfies CorpusSourceDescriptor;

if (!databaseUrl || !runPostgresTests) {
  describe.skip("corpus resource countries", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("corpus resource countries", () => {
    const { db, cleanUp } = openGatedTestDatabase(databaseUrl);
    const sources: SafeId<"caseLawSource">[] = [];

    cleanUp(async () => {
      if (sources.length > 0) {
        await db
          .delete(caseLawDecisions)
          .where(inArray(caseLawDecisions.sourceId, sources));
        await db
          .delete(caseLawSources)
          .where(inArray(caseLawSources.id, sources));
      }
    });

    const decisionOf = async (
      label: string,
      descriptor: CorpusSourceDescriptor | null,
    ) => {
      const [source] = await db
        .insert(caseLawSources)
        .values({
          adapterKey: `countries-${label}-${Bun.randomUUIDv7()}`,
          name: `Countries ${label}`,
          enabled: false,
          descriptor,
        })
        .returning({ id: caseLawSources.id });
      if (!source) {
        throw new Error("expected source row");
      }
      sources.push(source.id);
      const [decision] = await db
        .insert(caseLawDecisions)
        .values({
          sourceId: source.id,
          caseNumber: `countries-${label}-${Bun.randomUUIDv7()}`,
          court: "Synthetic court",
          country: "CZE",
          language: "cs",
          fulltext: "Synthetic decision text.",
        })
        .returning({ id: caseLawDecisions.id });
      if (!decision) {
        throw new Error("expected decision row");
      }
      return String(decision.id);
    };

    test("names the country of a served decision and not of a withheld one", async () => {
      const legacy = await decisionOf("legacy", null);
      const served = await decisionOf("served", OPEN_DATA);
      const withheld = await decisionOf("withheld", RESTRICTED);

      const countries = await corpusResourceCountries.decisions([
        legacy,
        served,
        withheld,
      ]);

      expect(countries.get(legacy)).toBe("CZE");
      expect(countries.get(served)).toBe("CZE");
      expect(countries.has(withheld)).toBe(false);
    });
  });
}
