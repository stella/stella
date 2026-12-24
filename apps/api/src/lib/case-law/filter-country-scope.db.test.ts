import type { PGlite } from "@electric-sql/pglite";
import { panic } from "better-result";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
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
import { decisionFilterValidationQuerySchema } from "@/api/handlers/case-law/decisions/filter-validation";
import { searchDecisionsBodySchema } from "@/api/handlers/case-law/decisions/search-schema";
import { createSafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import {
  callScopedCaseLawFilterScopeReader,
  CASE_LAW_FILTER_SCOPE_BASIS,
  caseLawLanguageMembershipQuery,
  readCaseLawFilterScope,
} from "@/api/lib/case-law/filter-country-scope";
import { redistributableCaseLawSource } from "@/api/lib/case-law/redistribution";
import { logger } from "@/api/lib/observability/logger";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";
import {
  explainRoot,
  indexedAccessPaths,
  orderedIndexAccess,
  scanOccurrences,
} from "@/api/tests/query-plans/plan-walker";
import { scaleTableToProfile } from "@/api/tests/query-plans/scale-profile";

const openSourceId = createSafeId<"caseLawSource">();
const withheldSourceId = createSafeId<"caseLawSource">();
const absentSourceId = createSafeId<"caseLawSource">();
const backlogSourceId = createSafeId<"caseLawSource">();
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

const WITHHELD_DESCRIPTOR = {
  allowsDerivedAi: false,
  allowsRedistribution: false,
  attribution: null,
  license: "restricted",
} as const;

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
    caseLawSourceRow({ id: backlogSourceId, adapterKey: "scope-backlog" }),
    caseLawSourceRow({
      id: withheldSourceId,
      adapterKey: "scope-withheld",
      descriptor: WITHHELD_DESCRIPTOR,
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
  expect(read).toEqual({
    basis: CASE_LAW_FILTER_SCOPE_BASIS.fresh,
    filters,
    removed: [],
  });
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
  ).toEqual({
    basis: CASE_LAW_FILTER_SCOPE_BASIS.fresh,
    filters: {},
    removed: [],
  });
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

/** The live view's pending window (`case_law_population_backlog_within_window`). */
const BACKLOG_WINDOW = 16_384;

/** Pending changes that touch no filter membership: a year bucket of a source. */
const queueUnrelatedChanges = async (rows: number) => {
  await db.execute(sql`
    INSERT INTO case_law_population_deltas (kind, country, source_id, value, delta)
    SELECT 'year', ${homeCountry}, ${backlogSourceId}::uuid, '1999', 1
    FROM generate_series(1, ${rows}::integer)
  `);
};

const foldPopulation = async (batchSize: number) =>
  (
    await client.query<{ done: boolean }>(
      "SELECT done FROM public.fold_case_law_population_counts($1)",
      [batchSize],
    )
  ).rows.at(0)?.done === true;

const drainPopulation = async () => {
  for (let batch = 0; batch < 64; batch += 1) {
    // db-await-in-loop: the fold owner drains its queue in bounded batches.
    if (await foldPopulation(2048)) {
      return;
    }
  }
  panic("The population fold did not drain");
};

/** Folded queue rows are dead tuples until vacuumed, as autovacuum does. */
const vacuumPopulation = async () => {
  await client.exec(
    "VACUUM case_law_population_deltas, case_law_population_counts",
  );
};

/**
 * Sources of one test alone. They end with it, their decisions and the index
 * entries of these included: the tests run in any order, and one that reads
 * every stored source would otherwise read another test's.
 */
const ownSources = async (
  sources: readonly ReturnType<typeof caseLawSourceRow>[],
) => {
  const ids = sources.map(({ id }) => id);
  await db.insert(caseLawSources).values([...sources]);
  return {
    [Symbol.asyncDispose]: async () => {
      await db
        .delete(caseLawDecisions)
        .where(inArray(caseLawDecisions.sourceId, ids));
      await db.delete(caseLawSources).where(inArray(caseLawSources.id, ids));
      await drainPopulation();
      await client.exec(
        "VACUUM (ANALYZE) case_law_decisions, case_law_sources",
      );
    },
  };
};

const countsStatus = async () => {
  const row = (
    await client.query<{ freshness: { status: string } }>(
      "SELECT public.read_case_law_population_freshness() AS freshness",
    )
  ).rows.at(0);
  return row?.freshness.status ?? panic("No population freshness");
};

test("the live counts include pending changes up to the window and no further", async () => {
  await drainPopulation();
  await queueUnrelatedChanges(BACKLOG_WINDOW);
  expect(await countsStatus()).toBe("current");
  await queueUnrelatedChanges(1);
  expect(await countsStatus()).toBe("stale");
  await drainPopulation();
  expect(await countsStatus()).toBe("current");
});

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

const LISTING_ONLY_METADATA = {
  _stellaPartialObservation: { isListingOnly: true },
};
const REDACTED_AT = new Date("2026-03-02T09:00:00.000Z");

const decisionArbitrary = fc.record({
  country: fc.constantFrom(...publicCountries, nonPublicCountry),
  court: fc.constantFrom(...COURTS),
  language: fc.constantFrom(...LANGUAGES),
  publication: fc.constantFrom(...PUBLICATIONS),
  sourceId: fc.constantFrom(openSourceId, withheldSourceId),
});

// Ids arrive in either case; the boundary schema reads them in canonical form.
const sourceFilterArbitrary = fc
  .constantFrom(openSourceId, withheldSourceId, absentSourceId)
  .chain((id) => fc.constantFrom(id, id.toUpperCase()));

const requestArbitrary = fc.record({
  country: fc.constantFrom(...publicCountries),
  court: fc.option(fc.constantFrom(...COURTS, UNKNOWN_COURT), {
    nil: undefined,
  }),
  courts: fc.uniqueArray(fc.constantFrom(...COURTS, UNKNOWN_COURT), {
    maxLength: 4,
  }),
  lang: fc.option(fc.constantFrom(...LANGUAGES), { nil: undefined }),
  sourceId: fc.option(sourceFilterArbitrary, { nil: undefined }),
  type: fc.option(fc.constantFrom("rozsudek"), { nil: undefined }),
});

const target = fc.nat({ max: 63 });

/** Corpus writes, fold progress and backlog changes, with reads between them. */
const stepArbitrary = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      type: fc.constant("insert"),
      decision: decisionArbitrary,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant("rename"),
      target,
      court: fc.constantFrom(...COURTS),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      type: fc.constantFrom("redact", "publish", "unpublish", "delete"),
      target,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      type: fc.constant("move"),
      target,
      sourceId: fc.constantFrom(openSourceId, withheldSourceId),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      type: fc.constant("fold"),
      batchSize: fc.integer({ min: 1, max: 3 }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ type: fc.constant("overflow") }) },
  { weight: 1, arbitrary: fc.record({ type: fc.constant("drain") }) },
  {
    weight: 4,
    arbitrary: fc.record({
      type: fc.constant("read"),
      request: requestArbitrary,
    }),
  },
);

type Step = typeof stepArbitrary extends fc.Arbitrary<infer T> ? T : never;

test(
  "population scope equals the published-view probes on fresh counts and never refuses more on stale ones",
  async () => {
    const caseLawDb = readerDb(db);
    const info = spyOn(logger, "info").mockImplementation(() => undefined);
    const staleEvents = () =>
      info.mock.calls.filter(
        ([event]) => event === "case_law.filter_scope.stale",
      ).length;
    let run = 0;
    let freshReads = 0;
    let staleReads = 0;
    const apply = async (step: Step, live: string[]) => {
      const at = (index: number) => live.at(index % Math.max(live.length, 1));
      switch (step.type) {
        case "insert": {
          const id = createSafeId<"caseLawDecision">();
          await db.insert(caseLawDecisions).values({
            id,
            sourceId: step.decision.sourceId,
            caseNumber: `${String(run)} Cdo ${String(live.length + 1)}/2026`,
            country: step.decision.country,
            court: step.decision.court,
            language: step.decision.language,
            metadata:
              step.decision.publication === "listing-only"
                ? LISTING_ONLY_METADATA
                : {},
            redactedAt:
              step.decision.publication === "redacted" ? REDACTED_AT : null,
          });
          live.push(id);
          return;
        }
        case "rename":
        case "redact":
        case "publish":
        case "unpublish":
        case "move":
        case "delete": {
          const id = at(step.target);
          if (id === undefined) {
            return;
          }
          const where = sql`${caseLawDecisions.id} = ${id}::uuid`;
          if (step.type === "delete") {
            await db.delete(caseLawDecisions).where(where);
            live.splice(live.indexOf(id), 1);
            return;
          }
          const change = {
            rename: { court: step.type === "rename" ? step.court : undefined },
            redact: { redactedAt: REDACTED_AT },
            publish: { metadata: {}, redactedAt: null },
            unpublish: { metadata: LISTING_ONLY_METADATA },
            move: {
              sourceId: step.type === "move" ? step.sourceId : undefined,
            },
          }[step.type];
          await db.update(caseLawDecisions).set(change).where(where);
          return;
        }
        case "fold":
          await foldPopulation(step.batchSize);
          return;
        case "overflow":
          await queueUnrelatedChanges(BACKLOG_WINDOW + 1);
          return;
        case "drain":
          await drainPopulation();
          return;
        case "read": {
          const { country, courts, ...sent } = step.request;
          // The route boundary reads ids in canonical lowercase.
          const { country: _country, ...filters } = v.parse(
            decisionFilterValidationQuerySchema,
            { ...sent, country },
          );
          const scoped = { country, filters, courts, caseLawDb };
          const readsCounts =
            courts.length > 0 ||
            (filters.court ?? "") !== "" ||
            filters.sourceId !== undefined;
          const status = await countsStatus();
          const legacy = await legacyScope(scoped);
          const before = staleEvents();
          const actual = await readCaseLawFilterScope(scoped);
          if (!readsCounts || status === "current") {
            freshReads += 1;
            expect(actual).toEqual({
              basis: CASE_LAW_FILTER_SCOPE_BASIS.fresh,
              ...legacy,
            });
            return;
          }
          staleReads += 1;
          expect(actual.basis).toBe(CASE_LAW_FILTER_SCOPE_BASIS.stale);
          expect(staleEvents()).toBe(before + 1);
          // Fail-open: whatever the probes accept is accepted, and only a
          // language, read from the decisions themselves, is refused.
          const refused = new Set(
            legacy.removed.map(({ field, value }) =>
              JSON.stringify([field, value]),
            ),
          );
          for (const { field, value } of actual.removed) {
            expect(field).toBe("lang");
            expect(refused.has(JSON.stringify([field, value]))).toBe(true);
          }
          // The counted filters themselves are kept, not merely unreported.
          expect(actual.filters.court).toBe(
            filters.court === "" ? undefined : filters.court,
          );
          expect(actual.filters.sourceId).toBe(filters.sourceId);
          return;
        }
        default:
          step satisfies never;
          panic("Unknown generated step");
      }
    };
    try {
      await assertProperty(
        "population scope equals the published-view probes on fresh counts and never refuses more on stale ones",
        fc.asyncProperty(
          fc.array(stepArbitrary, { minLength: 1, maxLength: 24 }),
          async (steps) => {
            run += 1;
            // Every sequence starts from the same empty corpus, so a
            // counterexample replays on its own.
            await db
              .delete(caseLawDecisions)
              .where(
                sql`${caseLawDecisions.sourceId} IN (${openSourceId}::uuid, ${withheldSourceId}::uuid)`,
              );
            await drainPopulation();
            const live: string[] = [];
            for (const step of steps) {
              // db-await-in-loop: generated steps are ordered writes and reads.
              await apply(step, live);
            }
          },
        ),
        { numRuns: 40 },
      );
    } finally {
      info.mockRestore();
    }
    // Both regimes were exercised, so neither assertion holds vacuously.
    expect(freshReads).toBeGreaterThan(0);
    expect(staleReads).toBeGreaterThan(0);
  },
  propertyTestTimeout(120_000),
);

test("while the population seed is pending every court and source is kept, a language is still read, and the state is logged", async () => {
  const info = spyOn(logger, "info").mockImplementation(() => undefined);
  await db.execute(
    sql`UPDATE case_law_population_seed_state SET phase = 'scan' WHERE slot = 0`,
  );
  try {
    const filters = {
      court: UNKNOWN_COURT,
      lang: "zz",
      sourceId: absentSourceId,
    };
    expect(
      await readCaseLawFilterScope({
        country: homeCountry,
        filters,
        courts: [UNKNOWN_COURT],
        caseLawDb: readerDb(db),
      }),
    ).toEqual({
      basis: CASE_LAW_FILTER_SCOPE_BASIS.building,
      filters: { court: UNKNOWN_COURT, sourceId: absentSourceId },
      removed: [{ field: "lang", value: "zz", countries: [] }],
    });
    expect(info).toHaveBeenCalledWith("case_law.filter_scope.building");
  } finally {
    await db.execute(
      sql`UPDATE case_law_population_seed_state SET phase = 'complete' WHERE slot = 0`,
    );
    info.mockRestore();
  }
});

test("a court held only abroad is removed with its holding countries", async () => {
  await drainPopulation();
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
    basis: CASE_LAW_FILTER_SCOPE_BASIS.fresh,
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
    expect(other).toEqual(first);
  }
});

test("court and source scope reads no decision relation at any court count", async () => {
  for (const courts of [[COURTS[0]], [...COURTS, UNKNOWN_COURT]]) {
    const captured: CapturedStatement[] = [];
    // db-await-in-loop: two fixed court counts, each explained on its own.
    await readCaseLawFilterScope({
      country: homeCountry,
      filters: { sourceId: openSourceId },
      courts,
      caseLawDb: capturingReaderDb(captured),
    });
    expect(captured).toHaveLength(1);
    const relations = (await plansOf(captured)).flatMap((plan) =>
      scanOccurrences(explainRoot(plan)).map(({ relation }) => relation),
    );
    expect(relations).toContain("case_law_population_counts");
    expect(
      relations.filter(
        (relation) =>
          relation === "case_law_decisions" ||
          relation === "case_law_population_projections",
      ),
    ).toEqual([]);
  }
});

// timeout: no wait to end sooner; the test stores and indexes 12,000 decisions in the in-process database.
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
      ).toContain("language <=");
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
}, 40_000);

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

const planSharedBlocks = (root: Record<string, unknown>): number => {
  const hit = root["Shared Hit Blocks"];
  const read = root["Shared Read Blocks"];
  return (
    (typeof hit === "number" ? hit : 0) + (typeof read === "number" ? read : 0)
  );
};

const sharedBlocks = (plan: unknown): number =>
  planSharedBlocks(explainRoot(plan));

/** Each captured statement executed and explained as the public reader. */
const plansOf = async (captured: readonly CapturedStatement[]) => {
  const plans: unknown[] = [];
  for (const { text, params } of captured) {
    // db-await-in-loop: a scope read issues at most one statement; each is measured in turn.
    plans.push(
      await client.transaction(async (tx) => {
        await tx.query("SET LOCAL ROLE stella_public_law_reader");
        return (
          await tx.query(
            `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`,
            params,
          )
        ).rows;
      }),
    );
  }
  return plans;
};

/** Shared blocks the captured statements touch, executed as the public reader. */
const blocksOf = async (captured: readonly CapturedStatement[]) =>
  (await plansOf(captured)).reduce<number>(
    (total, plan) => total + sharedBlocks(plan),
    0,
  );

/** One entry of the language index, and the source policy beside it. */
const LANGUAGE_CHECK_BLOCK_BUDGET = 16;
const LANGUAGE_INDEX = "case_law_decisions_country_language_date_listed_idx";
/** Open sources stored ahead of the late country's own. */
const EARLIER_SOURCES = 12;
/** The fixture's own distribution, at the size of a large corpus. */
const LARGE_CORPUS = {
  tables: {
    case_law_decisions: { reltuples: 10_000_000, allVisibleFraction: 0.9 },
  },
  attributes: [],
  scaleRelationPages: true,
};

type StoredBlock = {
  sourceId: string;
  country: string;
  language: string;
  decisions: number;
  /** One decision a day after this date; undated without one. */
  from: string | null;
};

const storeDecisions = async (block: StoredBlock) =>
  await db.execute(sql`
    INSERT INTO case_law_decisions (id, source_id, case_number, country, court, language, decision_date, metadata)
    SELECT gen_random_uuid(), ${block.sourceId}::uuid,
      ${`${block.country}-${block.language}-`}::text || i::text,
      ${block.country}, 'Stored court', ${block.language}, ${block.from}::date + i, '{}'
    FROM generate_series(1, ${block.decisions}::integer) i
  `);

// timeout: no wait to end sooner; the test reads and explains every pair of country and language twice in the in-process database.
test("a language check reads one entry for every country and language", async () => {
  const early = secondCountry ?? panic("Needs two public countries");
  const late = thirdCountry ?? panic("Needs three public countries");
  const largeCountries: ReadonlySet<string> = new Set([
    homeCountry,
    early,
    late,
  ]);
  const earlierSourceIds = Array.from({ length: EARLIER_SOURCES }, () =>
    createSafeId<"caseLawSource">(),
  );
  const lateSourceId = createSafeId<"caseLawSource">();
  const storedWithheldSourceId = createSafeId<"caseLawSource">();
  await using _sources = await ownSources([
    ...[...earlierSourceIds, lateSourceId].map((id, position) =>
      caseLawSourceRow({ id, adapterKey: `scope-stored-${position}` }),
    ),
    caseLawSourceRow({
      id: storedWithheldSourceId,
      adapterKey: "scope-stored-withheld",
      descriptor: WITHHELD_DESCRIPTOR,
    }),
  ]);
  const own = { sourceId: lateSourceId, country: late, from: "2000-01-01" };
  // Newer than every open decision, so the block stands where a check reads.
  const withheld = {
    sourceId: storedWithheldSourceId,
    country: late,
    decisions: 300,
    from: "2020-01-01",
  };
  // db-await-in-loop: storage order is the fixture; the late country's own decisions come last.
  for (const block of [
    ...earlierSourceIds.map((sourceId) => ({
      sourceId,
      country: early,
      language: "sk",
      decisions: 60,
      from: "2000-01-01",
    })),
    { ...withheld, language: "hu" },
    { ...withheld, language: "pl" },
    { ...own, language: "pl", decisions: 900 },
    { ...own, language: "de", decisions: 3, from: null },
    { ...own, country: homeCountry, language: "cs", decisions: 600 },
    ...PUBLIC_CASE_LAW_COUNTRIES.filter(
      (country) => !largeCountries.has(country),
    ).map((country) => ({ ...own, country, language: "en", decisions: 5 })),
  ]) {
    await storeDecisions(block);
  }
  await db.execute(sql`ANALYZE case_law_sources`);
  await db.execute(sql`ANALYZE case_law_decisions`);

  const stored = v.parse(
    v.array(
      v.object({
        country: v.string(),
        language: v.string(),
        open: v.boolean(),
      }),
    ),
    (
      await db.execute(sql`
        SELECT country, language, bool_or(
          source.descriptor IS NULL OR source.descriptor ->> 'allowsRedistribution' = 'true') AS open
        FROM case_law_published_decisions decision
        JOIN case_law_sources source ON source.id = decision.source_id
        GROUP BY country, language ORDER BY language, country
      `)
    ).rows,
  );
  const listed = new Set(
    stored
      .filter(({ open }) => open)
      .map(({ country, language }) => `${country} ${language}`),
  );
  const languages = [
    "aa",
    ...new Set(stored.map(({ language }) => language)),
    "zz",
  ];

  const checkGrid = async (statistics: string) => {
    const unexpected: unknown[] = [];
    let statement: CapturedStatement | undefined;
    for (const country of PUBLIC_CASE_LAW_COUNTRIES) {
      for (const language of languages) {
        const captured: CapturedStatement[] = [];
        // db-await-in-loop: each pair is one read, measured in turn.
        const { removed } = await readCaseLawFilterScope({
          country,
          filters: { lang: language },
          caseLawDb: capturingReaderDb(captured),
        });
        const roots = (await plansOf(captured)).map(explainRoot);
        const pair = {
          held: removed.length === 0,
          inOrder: roots.map((root) =>
            orderedIndexAccess(root, "case_law_decisions", LANGUAGE_INDEX),
          ),
          blocks: roots.map(planSharedBlocks),
        };
        if (
          pair.held !== listed.has(`${country} ${language}`) ||
          pair.blocks.length !== 1 ||
          pair.blocks.some((blocks) => blocks > LANGUAGE_CHECK_BLOCK_BUDGET) ||
          // A country of a few decisions may as well be read whole.
          (largeCountries.has(country) && pair.inOrder.includes(false))
        ) {
          unexpected.push({ statistics, country, language, ...pair });
        }
        statement = captured.at(0);
      }
    }
    expect(unexpected).toEqual([]);
    // A reused plan knows no value, so one stands for every pair.
    const reused = await client.exec(
      `EXPLAIN (GENERIC_PLAN, FORMAT JSON) ${statement?.text ?? panic("No check was read")}`,
    );
    const reusedRoot = explainRoot(reused.at(0)?.rows);
    expect(
      orderedIndexAccess(reusedRoot, "case_law_decisions", LANGUAGE_INDEX),
    ).toBe(true);
    expect(JSON.stringify(reusedRoot)).not.toContain("Sort Key");
  };
  await checkGrid("as stored");
  await scaleTableToProfile(db, "case_law_decisions", LARGE_CORPUS);
  await checkGrid("as a large corpus");
}, 20_000);

test("a language check asks for the source's policy and its decisions' mirror of it", async () => {
  const country = thirdCountry ?? panic("Needs three public countries");
  const closingSourceId = createSafeId<"caseLawSource">();
  const openingSourceId = createSafeId<"caseLawSource">();
  const steadySourceId = createSafeId<"caseLawSource">();
  await using _sources = await ownSources([
    caseLawSourceRow({ id: closingSourceId, adapterKey: "scope-closing" }),
    caseLawSourceRow({ id: openingSourceId, adapterKey: "scope-opening" }),
    caseLawSourceRow({ id: steadySourceId, adapterKey: "scope-steady" }),
  ]);
  const withhold = async (sourceId: string) =>
    await db.execute(sql`
      UPDATE case_law_sources SET descriptor = (
        SELECT descriptor FROM case_law_sources WHERE id = ${withheldSourceId}::uuid)
      WHERE id = ${sourceId}::uuid
    `);
  const changing = {
    sourceId: closingSourceId,
    country,
    decisions: 300,
    from: "2020-01-01",
  };
  await storeDecisions({ ...changing, language: "lt" });
  await storeDecisions({ ...changing, language: "lv" });
  await withhold(openingSourceId);
  await storeDecisions({
    ...changing,
    sourceId: openingSourceId,
    language: "et",
  });
  await storeDecisions({
    sourceId: steadySourceId,
    country,
    language: "lt",
    decisions: 1,
    from: "2000-01-01",
  });
  // Both policies change after the decisions took their mirror.
  await withhold(closingSourceId);
  await db.execute(sql`
    UPDATE case_law_sources SET descriptor = NULL WHERE id = ${openingSourceId}::uuid
  `);
  const mirrored = await db.execute(sql`
    SELECT DISTINCT language, source_redistribution FROM case_law_decisions
    WHERE source_id IN (${closingSourceId}::uuid, ${openingSourceId}::uuid) ORDER BY language
  `);
  expect(mirrored.rows).toEqual([
    { language: "et", source_redistribution: "withheld" },
    { language: "lt", source_redistribution: "allowed" },
    { language: "lv", source_redistribution: "allowed" },
  ]);
  for (const [lang, removed] of [
    ["et", ["lang"]],
    ["lt", []],
    ["lv", ["lang"]],
  ] as const) {
    // db-await-in-loop: three reads, one after the other.
    const read = await readCaseLawFilterScope({
      country,
      filters: { lang },
      caseLawDb: readerDb(db),
    });
    expect(read.removed.map(({ field }) => field)).toEqual([...removed]);
  }
});

/** The search body's own bound on `courts`, so the widest request is measured. */
const COURTS_MAX = (() => {
  const courts = v.unwrap(searchDecisionsBodySchema.entries.courts);
  const bound = courts.pipe.find((action) => action.type === "max_length");
  return bound !== undefined && "requirement" in bound
    ? bound.requirement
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

/** Folded counts: the court vocabulary's index pages and the policy check. */
const SCOPE_READ_BLOCK_BUDGET = 64;
/**
 * A full pending window of 16,384 queued changes is read twice, by the backlog
 * check and by the live view: about 235 blocks each with their index, on top
 * of the folded read.
 */
const SCOPE_READ_PENDING_WINDOW_BLOCK_BUDGET = 512;

test(
  "court and source scope reads the same blocks at N and 2N rejected rows",
  async () => {
    await db
      .insert(caseLawSources)
      .values(caseLawSourceRow({ id: missSourceId, adapterKey: "scope-miss" }));
    const measureInputs = async (withLegacy: boolean) => {
      const blocks: Record<string, { current: number; legacy: number }> = {};
      for (const [name, input] of Object.entries(missPathInputs())) {
        const current: CapturedStatement[] = [];
        const legacy: CapturedStatement[] = [];
        // db-await-in-loop: one fixed input per case, measured in isolation.
        const read = await readCaseLawFilterScope({
          ...input,
          caseLawDb: capturingReaderDb(current),
        });
        expect(read.basis).toBe(CASE_LAW_FILTER_SCOPE_BASIS.fresh);
        if (withLegacy) {
          await legacyScope({
            ...input,
            courts: input.courts ?? [],
            caseLawDb: capturingReaderDb(legacy),
          });
        }
        blocks[name] = {
          current: await blocksOf(current),
          legacy: await blocksOf(legacy),
        };
      }
      return blocks;
    };
    const measure = async () => {
      await drainPopulation();
      await vacuumPopulation();
      const folded = await measureInputs(true);
      // The widest backlog the live counts still read.
      await queueUnrelatedChanges(BACKLOG_WINDOW);
      const pending = await measureInputs(false);
      await drainPopulation();
      return { folded, pending };
    };
    await seedRejectedPopulation(2000, 0);
    const atN = await measure();
    await seedRejectedPopulation(2000, 2000);
    const at2N = await measure();
    for (const [regime, budget] of [
      ["folded", SCOPE_READ_BLOCK_BUDGET],
      ["pending", SCOPE_READ_PENDING_WINDOW_BLOCK_BUDGET],
    ] as const) {
      for (const [name, { current }] of Object.entries(atN[regime])) {
        expect({ regime, name, blocks: at2N[regime][name]?.current }).toEqual({
          regime,
          name,
          blocks: current,
        });
        expect(current).toBeLessThanOrEqual(budget);
      }
    }
    // The fixture reaches the fault: the probes grow with rejected rows.
    expect(
      Object.entries(atN.folded).some(
        ([name, { legacy }]) => (at2N.folded[name]?.legacy ?? 0) > legacy,
      ),
    ).toBe(true);
  },
  propertyTestTimeout(120_000),
);
