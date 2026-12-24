import type { PGlite } from "@electric-sql/pglite";
import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { inArray, sql } from "drizzle-orm";
import type { drizzle } from "drizzle-orm/pglite";
import * as v from "valibot";

import { PUBLIC_CASE_LAW_COUNTRIES } from "@stll/api-contract/case-law-launch-readiness";

import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import {
  caseLawLanguageMembershipQuery,
  readCaseLawFilterScope,
} from "@/api/lib/case-law/filter-country-scope";
import {
  capturingReaderDb,
  createFilterScopeDatabase,
  drainPopulation,
  openSourceId,
  planSharedBlocks,
  plansOf,
  readerDb,
  WITHHELD_DESCRIPTOR,
  withheldSourceId,
} from "@/api/tests/helpers/case-law-filter-scope-fixture";
import type { CapturedStatement } from "@/api/tests/helpers/case-law-filter-scope-fixture";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { withPublicLawReaderRole } from "@/api/tests/pglite-test-db";
import {
  explainRoot,
  indexedAccessPaths,
  orderedIndexAccess,
  scanOccurrences,
} from "@/api/tests/query-plans/plan-walker";
import { scaleTableToProfile } from "@/api/tests/query-plans/scale-profile";

const [firstCountry, secondCountry, thirdCountry] = PUBLIC_CASE_LAW_COUNTRIES;
const homeCountry = firstCountry ?? panic("No public case-law country");
let client: PGlite;
let db: ReturnType<typeof drizzle>;

beforeAll(async () => {
  ({ client, db } = await createFilterScopeDatabase());
});

afterAll(async () => {
  await client.close();
});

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
      await drainPopulation(client);
      await client.exec(
        "VACUUM (ANALYZE) case_law_decisions, case_law_sources",
      );
    },
  };
};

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
          caseLawDb: capturingReaderDb(client, captured),
        });
        const roots = (await plansOf(client, captured)).map(explainRoot);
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
