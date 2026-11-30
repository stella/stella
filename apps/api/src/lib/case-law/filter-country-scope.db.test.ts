import type { PGlite } from "@electric-sql/pglite";
import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import fc from "fast-check";
import * as v from "valibot";

import {
  type CaseLawScopedFilterField,
  type CaseLawScopedFilters,
  normalizeCaseLawCountryFilters,
} from "@stll/api-contract/case-law-filter-scope";
import { PUBLIC_CASE_LAW_COUNTRIES } from "@stll/api-contract/case-law-launch-readiness";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import {
  caseLawDecisions,
  caseLawSources,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import { searchDecisionsBodySchema } from "@/api/handlers/case-law/decisions/search-schema";
import { createSafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import {
  callScopedCaseLawFilterScopeReader,
  caseLawFilterPopulationQuery,
  caseLawLanguageMembershipQuery,
  readCaseLawFilterScope,
} from "@/api/lib/case-law/filter-country-scope";
import { redistributableCaseLawSource } from "@/api/lib/case-law/redistribution";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";
import {
  explainRoot,
  indexedAccessPaths,
  scanOccurrences,
} from "@/api/tests/query-plans/plan-walker";

const openSourceId = createSafeId<"caseLawSource">();
const withheldSourceId = createSafeId<"caseLawSource">();
const absentSourceId = createSafeId<"caseLawSource">();
let client: PGlite;
let db: ReturnType<typeof drizzle>;
let counted: ReturnType<typeof drizzle>;
let statements = 0;

const readerDb = (database: ReturnType<typeof drizzle>) =>
  asTestRaw<CaseLawPublicReadDb>(
    async <T>(read: (tx: CaseLawPublicReadTransaction) => Promise<T>) =>
      await withPublicLawReaderRole(
        database,
        async (roleTx) =>
          await read(asTestRaw<CaseLawPublicReadTransaction>(roleTx)),
      ),
  );

/** Statements a read issues inside its reader transaction, role setup excluded. */
const countingReaderDb = () => {
  let issued = 0;
  const caseLawDb = asTestRaw<CaseLawPublicReadDb>(
    async <T>(read: (tx: CaseLawPublicReadTransaction) => Promise<T>) =>
      await withPublicLawReaderRole(counted, async (roleTx) => {
        const before = statements;
        const value = await read(
          asTestRaw<CaseLawPublicReadTransaction>(roleTx),
        );
        issued += statements - before;
        return value;
      }),
  );
  return { caseLawDb, issued: () => issued };
};

const [firstCountry, secondCountry, thirdCountry] = PUBLIC_CASE_LAW_COUNTRIES;
const publicCountries = [firstCountry, secondCountry, thirdCountry].filter(
  (country) => country !== undefined,
);
const homeCountry = firstCountry ?? panic("No public case-law country");
// Decisions of a country no public surface admits must never name a holder.
const nonPublicCountry =
  ["ISL", "LIE", "MLT", "CYP", "LUX"].find(
    (country) => !PUBLIC_CASE_LAW_COUNTRIES.some((open) => open === country),
  ) ?? panic("Every candidate country is public");

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  counted = drizzle({
    client,
    logger: {
      logQuery: () => {
        statements += 1;
      },
    },
  });
  await db.insert(caseLawSources).values([
    caseLawSourceRow({ id: openSourceId, adapterKey: "scope-open" }),
    caseLawSourceRow({
      id: withheldSourceId,
      adapterKey: "scope-withheld",
      descriptor: {
        allowsDerivedAi: false,
        allowsRedistribution: false,
        attribution: null,
        license: "restricted",
      },
    }),
  ]);
});

afterAll(async () => {
  await client.close();
});

test("decision type syntax validation requires no corpus read", async () => {
  const filters = { type: "foreign-type" };
  const read = await readCaseLawFilterScope({
    country: "CZE",
    filters,
    caseLawDb: asTestRaw(async () => {
      throw new Error("Unexpected corpus read");
    }),
  });
  expect(read).toEqual({ filters, removed: [] });
});

test("blank filters require no corpus read and are absent", async () => {
  expect(
    await readCaseLawFilterScope({
      country: "CZE",
      filters: { court: "", lang: "", type: "" },
      caseLawDb: asTestRaw(async () => {
        throw new Error("Unexpected corpus read");
      }),
    }),
  ).toEqual({ filters: {}, removed: [] });
});

type LegacyField = "court" | "lang" | "sourceId";

/**
 * The scope as it was read before the population counts answered it: one
 * `LIMIT 1` probe of the published view per value, and per public country
 * for a court. Rows are de-duplicated, so a court named by both `court` and
 * `courts` lists each holding country once.
 */
const legacyScope = async ({
  country,
  filters,
  courts,
  caseLawDb,
}: {
  country: string;
  filters: CaseLawScopedFilters;
  courts: readonly string[];
  caseLawDb: CaseLawPublicReadDb;
}) => {
  const countriesByField: Record<CaseLawScopedFilterField, string[]> = {
    court: [],
    lang: [],
    type: [],
    sourceId: [],
  };
  if (filters.type !== undefined) {
    countriesByField.type.push(country);
  }
  const requested = [
    ...(["court", "lang", "sourceId"] as const).flatMap((field) => {
      const value = filters[field];
      return value === undefined || value === "" ? [] : [{ field, value }];
    }),
    ...courts.map((value) => ({ field: "court" as const, value })),
  ];
  if (requested.length === 0) {
    return normalizeCaseLawCountryFilters({
      country,
      filters,
      countriesByField,
    });
  }
  const probed = await caseLawDb(async (tx) => {
    const conditions = (field: LegacyField, value: string) =>
      ({
        court: eq(publishedCaseLawDecisions.court, value),
        lang: eq(publishedCaseLawDecisions.language, value),
        sourceId: sql`${publishedCaseLawDecisions.sourceId} = ${value}::uuid`,
      })[field];
    const probes = requested.flatMap(({ field, value }) =>
      (field === "court" ? PUBLIC_CASE_LAW_COUNTRIES : [country]).map(
        (candidate) =>
          tx
            .select({
              field: sql<LegacyField>`${field}::text`.as("facet_key"),
              value: sql<string>`${value}::text`.as("value"),
              country: sql<string>`${candidate}::text`.as("country"),
            })
            .from(publishedCaseLawDecisions)
            .innerJoin(
              caseLawSources,
              eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
            )
            .where(
              and(
                eq(publishedCaseLawDecisions.country, candidate),
                conditions(field, value),
                redistributableCaseLawSource,
              ),
            )
            .limit(1),
      ),
    );
    const [first, second, ...rest] = probes;
    if (first === undefined) {
      return panic("A legacy scope read requires a probe");
    }
    return second === undefined
      ? await first
      : await unionAll(first, second, ...rest);
  });
  const seen = new Set<string>();
  const rows = probed.filter((row) => {
    const key = JSON.stringify([row.field, row.value, row.country]);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
  for (const row of rows) {
    if (row.value === filters[row.field]) {
      countriesByField[row.field].push(row.country);
    }
  }
  const normalized = normalizeCaseLawCountryFilters({
    country,
    filters,
    countriesByField,
  });
  for (const value of courts) {
    const countries = rows
      .filter((row) => row.field === "court" && row.value === value)
      .map((row) => row.country);
    if (!countries.includes(country)) {
      normalized.removed.push({ field: "court", value, countries });
    }
  }
  return normalized;
};

// Stored court spellings include apex abbreviations and diacritics: the scope
// compares stored text exactly, and reading an alias onto a court is the
// caller's step before this one.
const COURTS = [
  "Nejvyšší soud",
  "NS",
  "NSS",
  "ÚS",
  "Ústavní soud",
  "Krajský soud v Brně",
] as const;
const UNKNOWN_COURT = "Okresní soud v Kutné Hoře";
const LANGUAGES = ["cs", "sk", "de"] as const;
const PUBLICATIONS = ["published", "listing-only", "redacted"] as const;

const decisionArbitrary = fc.record({
  country: fc.constantFrom(...publicCountries, nonPublicCountry),
  court: fc.constantFrom(...COURTS),
  language: fc.constantFrom(...LANGUAGES),
  publication: fc.constantFrom(...PUBLICATIONS),
  sourceId: fc.constantFrom(openSourceId, withheldSourceId),
  removed: fc.boolean(),
});

const requestArbitrary = fc.record({
  country: fc.constantFrom(...publicCountries),
  court: fc.option(fc.constantFrom(...COURTS, UNKNOWN_COURT), {
    nil: undefined,
  }),
  courts: fc.uniqueArray(fc.constantFrom(...COURTS, UNKNOWN_COURT), {
    maxLength: 4,
  }),
  lang: fc.option(fc.constantFrom(...LANGUAGES), { nil: undefined }),
  sourceId: fc.option(
    fc.constantFrom(openSourceId, withheldSourceId, absentSourceId),
    { nil: undefined },
  ),
  type: fc.option(fc.constantFrom("rozsudek"), { nil: undefined }),
});

test(
  "population scope equals the published-view probes for every corpus and filter",
  async () => {
    const caseLawDb = readerDb(db);
    let run = 0;
    await assertProperty(
      "population scope equals the published-view probes for every corpus and filter",
      fc.asyncProperty(
        fc.array(decisionArbitrary, { maxLength: 12 }),
        fc.array(requestArbitrary, { minLength: 1, maxLength: 4 }),
        async (decisions, requests) => {
          run += 1;
          const rows = decisions.map((decision, index) => ({
            id: createSafeId<"caseLawDecision">(),
            sourceId: decision.sourceId,
            caseNumber: `${String(run)} Cdo ${String(index + 1)}/2026`,
            country: decision.country,
            court: decision.court,
            language: decision.language,
            metadata:
              decision.publication === "listing-only"
                ? { _stellaPartialObservation: { isListingOnly: true } }
                : {},
            redactedAt:
              decision.publication === "redacted"
                ? new Date("2026-03-02T09:00:00.000Z")
                : null,
            removed: decision.removed,
          }));
          if (rows.length > 0) {
            await db
              .insert(caseLawDecisions)
              .values(rows.map(({ removed: _removed, ...row }) => row));
          }
          // A removal must withdraw the court as the view does.
          const removedIds = rows
            .filter((row) => row.removed)
            .map((row) => row.id);
          if (removedIds.length > 0) {
            await db
              .delete(caseLawDecisions)
              .where(inArray(caseLawDecisions.id, removedIds));
          }
          for (const { country, courts, ...filters } of requests) {
            const scoped = {
              country,
              filters: Object.fromEntries(
                Object.entries(filters).filter(
                  ([, value]) => value !== undefined,
                ),
              ),
              courts,
              caseLawDb,
            };
            expect(await readCaseLawFilterScope(scoped)).toEqual(
              await legacyScope(scoped),
            );
          }
        },
      ),
      { numRuns: 40 },
    );
  },
  propertyTestTimeout(60_000),
);

test("a court held only abroad is removed with its holding countries", async () => {
  const foreignCountry = secondCountry ?? panic("Needs two public countries");
  await db.insert(caseLawDecisions).values({
    id: createSafeId<"caseLawDecision">(),
    sourceId: openSourceId,
    caseNumber: "4 Obo 12/2026",
    country: foreignCountry,
    court: "Najvyšší súd Slovenskej republiky",
    language: "sk",
    metadata: {},
  });
  expect(
    await readCaseLawFilterScope({
      country: homeCountry,
      filters: { court: "Najvyšší súd Slovenskej republiky" },
      caseLawDb: readerDb(db),
    }),
  ).toEqual({
    filters: {},
    removed: [
      {
        field: "court",
        value: "Najvyšší súd Slovenskej republiky",
        countries: [foreignCountry],
      },
    ],
  });
});

test("one statement per call whatever the number of courts, and one per call across phrasings", async () => {
  for (const courts of [[COURTS[0]], [...COURTS, UNKNOWN_COURT]]) {
    const { caseLawDb, issued } = countingReaderDb();
    await readCaseLawFilterScope({
      country: homeCountry,
      filters: { court: COURTS[1], lang: "cs", sourceId: openSourceId },
      courts,
      caseLawDb,
    });
    expect(issued()).toBe(1);
  }
  const { caseLawDb, issued } = countingReaderDb();
  const readFilterScope = callScopedCaseLawFilterScopeReader();
  const phrasing = async () =>
    await readFilterScope({
      country: homeCountry,
      filters: { court: COURTS[0] },
      courts: [COURTS[2]],
      caseLawDb,
    });
  const [first, ...others] = await Promise.all([
    phrasing(),
    phrasing(),
    phrasing(),
  ]);
  expect(issued()).toBe(1);
  for (const other of others) {
    expect(other).toEqual(first ?? panic("No phrasing answered"));
  }
});

test("court and source scope reads no decision relation at any court count", async () => {
  for (const courts of [[COURTS[0]], [...COURTS, UNKNOWN_COURT]]) {
    await withPublicLawReaderRole(db, async (roleTx) => {
      const query = caseLawFilterPopulationQuery({
        tx: asTestRaw<CaseLawPublicReadTransaction>(roleTx),
        country: homeCountry,
        courts,
        sourceId: openSourceId,
      });
      const relations = scanOccurrences(
        explainRoot(await roleTx.execute(sql`EXPLAIN (FORMAT JSON) ${query}`)),
      ).map(({ relation }) => relation);
      expect(relations).toContain("case_law_population_counts");
      expect(
        relations.filter(
          (relation) =>
            relation === "case_law_decisions" ||
            relation === "case_law_population_projections",
        ),
      ).toEqual([]);
    });
  }
});

test("the language probe keeps an indexed plan at N and 10N", async () => {
  let previousRows = 0;
  for (const rows of [1200, 12_000]) {
    await db.execute(sql`
      INSERT INTO case_law_decisions (id, source_id, case_number, country, court, language, metadata)
      SELECT gen_random_uuid(), ${openSourceId}::uuid, 'bulk-' || i::text, 'CZE', 'Bulk court', 'cs', '{}'
      FROM generate_series(${previousRows + 1}::integer, ${rows}::integer) i
    `);
    previousRows = rows;
    await db.execute(sql`ANALYZE case_law_decisions`);
    await withPublicLawReaderRole(db, async (roleTx) => {
      const query = caseLawLanguageMembershipQuery({
        tx: asTestRaw<CaseLawPublicReadTransaction>(roleTx),
        country: "CZE",
        language: "zz",
      });
      const root = explainRoot(
        await roleTx.execute(sql`EXPLAIN (FORMAT JSON) ${query}`),
      );
      const decisions = scanOccurrences(root).filter(
        ({ relation }) => relation === "case_law_decisions",
      );
      expect(decisions).toHaveLength(1);
      expect(
        indexedAccessPaths(root, "case_law_decisions", { accessKind: "index" }),
      ).toHaveLength(1);
      expect(
        decisions
          .at(0)
          ?.indexCond?.replaceAll(/[()]/gu, "")
          .replaceAll("::text", ""),
      ).toContain("language =");
      await roleTx.execute(sql`SET LOCAL enable_indexscan = off`);
      await roleTx.execute(sql`SET LOCAL enable_bitmapscan = off`);
      expect(
        scanOccurrences(
          explainRoot(
            await roleTx.execute(sql`EXPLAIN (FORMAT JSON) ${query}`),
          ),
        ).some(
          ({ relation, nodeType }) =>
            relation === "case_law_decisions" && nodeType === "Seq Scan",
        ),
      ).toBe(true);
      expect(await query).toEqual([]);
    });
  }
});

type CapturedStatement = { text: string; params: unknown[] };

const capturingReaderDb = (captured: CapturedStatement[]) => {
  const capturing = drizzle({
    client,
    logger: {
      logQuery: (text, params) => {
        if (!/^\s*set\b/iu.test(text)) {
          captured.push({ text, params });
        }
      },
    },
  });
  return readerDb(capturing);
};

const sharedBlocks = (plan: unknown): number => {
  const root = explainRoot(plan);
  const hit = root["Shared Hit Blocks"];
  const read = root["Shared Read Blocks"];
  return (
    (typeof hit === "number" ? hit : 0) + (typeof read === "number" ? read : 0)
  );
};

/** Shared blocks the captured statements touch, executed as the public reader. */
const blocksOf = async (captured: readonly CapturedStatement[]) => {
  let total = 0;
  for (const { text, params } of captured) {
    // db-await-in-loop: a scope read issues at most one statement; each is measured in turn.
    total += await client.transaction(async (tx) => {
      await tx.query("SET LOCAL ROLE stella_public_law_reader");
      const explained = await tx.query(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`,
        params,
      );
      return sharedBlocks(explained.rows);
    });
  }
  return total;
};

/** The search body's own bound on `courts`, so the widest request is measured. */
const COURTS_MAX = (() => {
  const courts = v.unwrap(searchDecisionsBodySchema.entries.courts);
  const bound = courts.pipe.find((action) => action.type === "max_length");
  return bound !== undefined && "requirement" in bound
    ? Number(bound.requirement)
    : panic("The search courts filter states no maximum");
})();

const MISS_COURT = "Vrchní soud v Olomouci";
const missSourceId = createSafeId<"caseLawSource">();

/**
 * Rows every probe of the miss path has to reject: the court and source held
 * only abroad, unpublished, redacted or under a withheld source at home.
 */
const seedRejectedPopulation = async (rows: number, offset: number) => {
  const foreign = secondCountry ?? panic("Needs two public countries");
  await db.execute(sql`
    INSERT INTO case_law_decisions (id, source_id, case_number, country, court, language, metadata, redacted_at)
    SELECT gen_random_uuid(),
      CASE i % 4 WHEN 0 THEN ${withheldSourceId}::uuid ELSE ${missSourceId}::uuid END,
      'rejected-' || i::text,
      CASE i % 4 WHEN 1 THEN ${foreign} WHEN 2 THEN ${nonPublicCountry} ELSE ${homeCountry} END,
      ${MISS_COURT}, 'cs',
      CASE i % 4 WHEN 3 THEN '{"_stellaPartialObservation":{"isListingOnly":true}}'::jsonb ELSE '{}'::jsonb END,
      CASE WHEN i % 8 = 7 THEN now() ELSE NULL END
    FROM generate_series(${offset + 1}::integer, ${offset + rows}::integer) i
  `);
  await db.execute(sql`ANALYZE case_law_decisions`);
};

type ScopeInput = Omit<
  Parameters<typeof readCaseLawFilterScope>[0],
  "caseLawDb"
>;

/** Each membership filter as a hit, held only elsewhere, and absent everywhere. */
const missPathInputs = (): Record<string, ScopeInput> => ({
  courtHit: { country: homeCountry, filters: { court: COURTS[0] } },
  courtElsewhere: { country: homeCountry, filters: { court: MISS_COURT } },
  courtAbsent: { country: homeCountry, filters: { court: UNKNOWN_COURT } },
  courtsAtMax: {
    country: homeCountry,
    filters: {},
    courts: Array.from({ length: COURTS_MAX }, (_unused, index) =>
      index === 0 ? MISS_COURT : `${UNKNOWN_COURT} ${String(index)}`,
    ),
  },
  sourceHit: { country: homeCountry, filters: { sourceId: openSourceId } },
  sourceElsewhere: {
    country: homeCountry,
    filters: { sourceId: missSourceId },
  },
  sourceAbsent: { country: homeCountry, filters: { sourceId: absentSourceId } },
});

const SCOPE_READ_BLOCK_BUDGET = 64;

test(
  "court and source scope reads the same blocks at N and 2N rejected rows",
  async () => {
    await db
      .insert(caseLawSources)
      .values(caseLawSourceRow({ id: missSourceId, adapterKey: "scope-miss" }));
    // The live view's pending window is bounded by the view itself; the
    // folded counts are what a request reads in steady state.
    const fold = async () => {
      for (let batch = 0; batch < 64; batch += 1) {
        // db-await-in-loop: the fold owner drains its queue in bounded batches.
        const result = await client.query<{ done: boolean }>(
          "SELECT done FROM public.fold_case_law_population_counts(2048)",
        );
        if (result.rows.at(0)?.done === true) {
          return;
        }
      }
      panic("The population fold did not drain");
    };
    const measure = async () => {
      await fold();
      const blocks: Record<string, { current: number; legacy: number }> = {};
      for (const [name, input] of Object.entries(missPathInputs())) {
        const current: CapturedStatement[] = [];
        const legacy: CapturedStatement[] = [];
        // db-await-in-loop: one fixed input per case, measured in isolation.
        await readCaseLawFilterScope({
          ...input,
          caseLawDb: capturingReaderDb(current),
        });
        await legacyScope({
          ...input,
          courts: input.courts ?? [],
          caseLawDb: capturingReaderDb(legacy),
        });
        blocks[name] = {
          current: await blocksOf(current),
          legacy: await blocksOf(legacy),
        };
      }
      return blocks;
    };
    await seedRejectedPopulation(2000, 0);
    const atN = await measure();
    await seedRejectedPopulation(2000, 2000);
    const at2N = await measure();
    for (const [name, { current }] of Object.entries(atN)) {
      expect({ name, blocks: at2N[name]?.current }).toEqual({
        name,
        blocks: current,
      });
      expect(current).toBeLessThanOrEqual(SCOPE_READ_BLOCK_BUDGET);
    }
    // The fixture reaches the fault: the probes grow with rejected rows.
    expect(
      Object.entries(atN).some(
        ([name, { legacy }]) => (at2N[name]?.legacy ?? 0) > legacy,
      ),
    ).toBe(true);
  },
  propertyTestTimeout(60_000),
);
