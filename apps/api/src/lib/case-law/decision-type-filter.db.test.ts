import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { DEFAULT_SEARCH_EXCERPT } from "@stll/api-contract/search";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";

import {
  caseLawDecisions,
  caseLawSearchDocuments,
  caseLawSources,
} from "@/api/db/schema";
import { courtWeightMapFromSeed } from "@/api/handlers/case-law/court-weight-seed";
import { caseLawSearchPlan } from "@/api/handlers/case-law/decisions/search";
import { createSafeId } from "@/api/lib/branded-types";
import { DEFAULT_SEARCH_SORT } from "@/api/lib/legal-search/corpus-search-order";
import { createFtsConfigCache } from "@/api/lib/legal-search/fts-config";
import { providerSearchPlan } from "@/api/lib/legal-search/pg-fts-legal-provider";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const WORD = "zqxdecisiontype";

test("both Postgres searches match stated types regardless of casing within the requested country", async () => {
  const client = await createTestPglite();
  const db = drizzle({ client });
  await db.execute(
    sql`CREATE TEXT SEARCH CONFIGURATION public.stella_unaccent (COPY = pg_catalog.simple)`,
  );
  const sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values(caseLawSourceRow({ id: sourceId }));
  const decisions = ["CZE", "SVK"].flatMap((country) =>
    ["nález", "Nález", "uznesenie", null].map((decisionType, index) => ({
      id: createSafeId<"caseLawDecision">(),
      sourceId,
      country,
      language: country === "CZE" ? "cs" : "sk",
      court: country === "CZE" ? "Ústavní soud" : "Ústavný súd SR",
      caseNumber: `${country}-${index}`,
      decisionType,
      decisionDate: "2020-01-01",
    })),
  );
  await db.insert(caseLawDecisions).values(decisions);
  await db.insert(caseLawSearchDocuments).values(
    decisions.map(({ id, language }) => ({
      decisionId: id,
      searchableText: WORD,
      language,
      regconfig: "simple",
      tsv: sql`to_tsvector('simple', ${WORD})`,
    })),
  );
  const configs = await createFtsConfigCache(async () => [
    { language: "cs", regconfig: "simple", useUnaccent: false },
    { language: "sk", regconfig: "simple", useUnaccent: false },
  ]).loadFtsSearchConfigs();
  const courtWeights = courtWeightMapFromSeed();
  for (const country of ["CZE", "SVK"]) {
    const expected = decisions
      .filter(
        (row) =>
          row.country === country &&
          row.decisionType?.toLowerCase() === "nález",
      )
      .map(({ id }) => String(id))
      .toSorted();
    for (const decisionType of ["nález", "Nález", "NÁLEZ"]) {
      const search = caseLawSearchPlan({
        body: { country, query: WORD, decisionType },
        configs,
        courtWeights,
        excerpt: DEFAULT_SEARCH_EXCERPT,
        limit: 10,
        parsedCursor: null,
        queryUsed: WORD,
        sort: DEFAULT_SEARCH_SORT,
      });
      const provider = providerSearchPlan({
        configs,
        courtWeights,
        parsedCursor: null,
        query: {
          jurisdiction: country,
          limit: 10,
          query: WORD,
          documentType: decisionType,
        },
      });
      for (const plan of [search, provider]) {
        const result = await db.execute(plan.hits);
        expect(
          result.rows.map((row) => String(row["decision_id"])).toSorted(),
        ).toEqual(expected);
      }
    }
  }
  await client.close();
}, 60_000);

test("the type facet folds stated spellings into one kind, and filtering by it returns every spelling", async () => {
  const client = await createTestPglite();
  const db = drizzle({ client });
  await db.execute(
    sql`CREATE TEXT SEARCH CONFIGURATION public.stella_unaccent (COPY = pg_catalog.simple)`,
  );
  const sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values(caseLawSourceRow({ id: sourceId }));
  const stated = [
    "usnesení",
    "usn.",
    "usnesení",
    "rozsudek",
    "zzz-nepojmenovaný-typ",
    // Stored casings, a joined list and a docket number, as production has.
    "Uznesenie",
    "uznesenie,uznesenie",
    "63 az 17/2026 - 28",
  ];
  const ORDER_STATED = new Set([
    "usnesení",
    "usn.",
    "Uznesenie",
    "uznesenie,uznesenie",
  ]);
  const decisions = stated.map((decisionType, index) => ({
    id: createSafeId<"caseLawDecision">(),
    sourceId,
    country: "CZE",
    language: "cs",
    court: "Nejvyšší soud",
    caseNumber: `CZE-${index}`,
    decisionType,
    decisionDate: "2020-01-01",
  }));
  await db.insert(caseLawDecisions).values(decisions);
  await db.insert(caseLawSearchDocuments).values(
    decisions.map(({ id, language }) => ({
      decisionId: id,
      searchableText: WORD,
      language,
      regconfig: "simple",
      tsv: sql`to_tsvector('simple', ${WORD})`,
    })),
  );
  const configs = await createFtsConfigCache(async () => [
    { language: "cs", regconfig: "simple", useUnaccent: false },
  ]).loadFtsSearchConfigs();
  const courtWeights = courtWeightMapFromSeed();
  const plan = (decisionType: string | undefined) =>
    caseLawSearchPlan({
      body: {
        country: "CZE",
        query: WORD,
        ...(decisionType === undefined ? {} : { decisionType }),
      },
      configs,
      courtWeights,
      excerpt: DEFAULT_SEARCH_EXCERPT,
      limit: 10,
      parsedCursor: null,
      queryUsed: WORD,
      sort: DEFAULT_SEARCH_SORT,
    });
  const idsWhere = (wanted: (type: string) => boolean) =>
    decisions
      .filter(({ decisionType }) => wanted(decisionType))
      .map(({ id }) => String(id))
      .toSorted();
  const hitIds = async (decisionType: string) =>
    (await db.execute(plan(decisionType).hits)).rows
      .map((row) => String(row["decision_id"]))
      .toSorted();

  const facet = await db.execute(plan(undefined).facets.decisionType);
  expect(
    facet.rows.map((row) => [String(row["value"]), Number(row["count"])]),
  ).toEqual([
    ["order", 5],
    ["other", 2],
    ["judgment", 1],
  ]);

  const orderIds = idsWhere((type) => ORDER_STATED.has(type));
  expect(orderIds.length).toBe(5);
  for (const requested of ["order", "usnesení", "Usn."]) {
    expect(await hitIds(requested)).toEqual(orderIds);
  }
  expect(await hitIds("other")).toEqual(
    idsWhere((type) => type.startsWith("zzz") || type.startsWith("63 ")),
  );
  await client.close();
}, 60_000);

test("Postgres type filters and facets classify French spellings by jurisdiction", async () => {
  const client = await createTestPglite();
  const db = drizzle({ client });
  await db.execute(
    sql`CREATE TEXT SEARCH CONFIGURATION public.stella_unaccent (COPY = pg_catalog.simple)`,
  );
  const sourceId = createSafeId<"caseLawSource">();
  const hudocSourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values([
    caseLawSourceRow({ id: sourceId }),
    caseLawSourceRow({
      id: hudocSourceId,
      adapterKey: ADAPTER_KEYS.COE_ECHR,
      name: "European Court of Human Rights",
    }),
  ]);
  const legacyTypes = [
    "nález",
    "Nález",
    "uznesenie",
    "rozsudek",
    "arrêt",
    "décision",
    null,
  ];
  const typesByCountry = {
    CZE: legacyTypes,
    SVK: [...legacyTypes, "rozhodnutí"],
    COE: ["arrêt", "décision", "judgment", "decision", null],
  };
  const courts = {
    CZE: { language: "cs", court: "Ústavní soud", sourceId },
    SVK: { language: "sk", court: "Ústavný súd SR", sourceId },
    COE: {
      language: "fr",
      court: "European Court of Human Rights",
      sourceId: hudocSourceId,
    },
  };
  const decisions = (["CZE", "SVK", "COE"] as const).flatMap((country) =>
    typesByCountry[country].map((decisionType, index) => ({
      id: createSafeId<"caseLawDecision">(),
      ...courts[country],
      country,
      caseNumber: `${country}-${index}`,
      decisionType,
      decisionDate: "2020-01-01",
    })),
  );
  await db.insert(caseLawDecisions).values(decisions);
  await db.insert(caseLawSearchDocuments).values(
    decisions.map(({ id, language }) => ({
      decisionId: id,
      searchableText: WORD,
      language,
      regconfig: "simple",
      tsv: sql`to_tsvector('simple', ${WORD})`,
    })),
  );
  const configs = await createFtsConfigCache(async () => [
    { language: "cs", regconfig: "simple", useUnaccent: false },
    { language: "sk", regconfig: "simple", useUnaccent: false },
    { language: "fr", regconfig: "simple", useUnaccent: false },
  ]).loadFtsSearchConfigs();
  const courtWeights = courtWeightMapFromSeed();
  for (const country of ["CZE", "SVK", "COE"]) {
    const literalRequests = [
      "nález",
      "Nález",
      "NÁLEZ",
      "ARRÊT",
      "DÉCISION",
    ].map((requested) => [requested, [requested.toLowerCase()]] as const);
    const canonicalRequests =
      country === "COE"
        ? {
            judgment: ["arrêt", "judgment"],
            decision: ["décision", "decision"],
            other: [],
          }
        : {
            judgment: ["rozsudek"],
            rozsudek: ["rozsudek"],
            decision: country === "SVK" ? ["rozhodnutí"] : [],
            other: ["arrêt", "décision"],
          };
    for (const [decisionType, admitted] of [
      ...literalRequests,
      ...Object.entries(canonicalRequests),
    ]) {
      const expected = decisions
        .filter(
          (row) =>
            row.country === country &&
            row.decisionType !== null &&
            admitted.includes(row.decisionType.toLowerCase()),
        )
        .map(({ id }) => String(id))
        .toSorted();
      const search = caseLawSearchPlan({
        body: { country, query: WORD, decisionType },
        configs,
        courtWeights,
        excerpt: DEFAULT_SEARCH_EXCERPT,
        limit: 10,
        parsedCursor: null,
        queryUsed: WORD,
        sort: DEFAULT_SEARCH_SORT,
      });
      const provider = providerSearchPlan({
        configs,
        courtWeights,
        parsedCursor: null,
        query: {
          jurisdiction: country,
          limit: 10,
          query: WORD,
          documentType: decisionType,
        },
      });
      for (const plan of [search, provider]) {
        const result = await db.execute(plan.hits);
        expect(
          result.rows.map((row) => String(row["decision_id"])).toSorted(),
        ).toEqual(expected);
      }
      if (country === "COE" && decisionType === "judgment") {
        const facet = await db.execute(search.facets.decisionType);
        expect(
          facet.rows.map(({ value, count }) => [value, Number(count)]),
        ).toEqual([
          ["decision", 2],
          ["judgment", 2],
        ]);
      }
    }
  }
  const widenedHudocCounts = [];
  for (const documentType of ["judgment", "other"]) {
    const plan = providerSearchPlan({
      configs,
      courtWeights,
      parsedCursor: null,
      query: { jurisdiction: "CZE", limit: 10, query: WORD, documentType },
    });
    const facet = await db.execute(plan.facets.country);
    widenedHudocCounts.push(
      facet.rows.find(({ value }) => value === "COE")?.["count"],
    );
  }
  expect(widenedHudocCounts).toEqual([2, undefined]);

  const global = providerSearchPlan({
    configs,
    courtWeights,
    parsedCursor: null,
    query: { limit: 10, query: WORD, documentType: "other" },
  });
  const legacyFrenchIds = decisions
    .filter(
      ({ country, decisionType }) =>
        country !== "COE" &&
        (decisionType === "arrêt" || decisionType === "décision"),
    )
    .map(({ id }) => String(id))
    .toSorted();
  expect(
    (await db.execute(global.hits)).rows
      .map(({ decision_id }) => String(decision_id))
      .toSorted(),
  ).toEqual(legacyFrenchIds);
  await client.close();
});
