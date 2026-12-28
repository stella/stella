import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq, inArray, not, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";

import { parseCaseLawReadingLanguages } from "@stll/api-contract/case-law-reading-languages";
import {
  DECISION_LIST_SORTS,
  type DecisionListSort,
} from "@stll/api-contract/search";
import { assertProperty } from "@stll/property-testing";

import { caseLawSources, publishedCaseLawDecisions } from "@/api/db/schema";
import {
  DECISION_TYPE_CAPPED_WALK_PAGES,
  decisionFilterConditions,
  listDecisionsPageQuery,
  readDecisionBandPage,
  readDecisionBandRowsAhead,
} from "@/api/handlers/case-law/decisions/list";
import { createSafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import {
  DECISION_DATE_BANDS,
  type DecisionDateBand,
  decisionDateBandAfterSql,
  decisionDateBandOrderBySql,
  decisionDateBandSql,
  type DecisionDatePosition,
  decisionDatePositionOf,
} from "@/api/lib/case-law/decision-date-order";
import { languageVersionRankSql } from "@/api/lib/case-law/decision-language-sql";
import { redistributableCaseLawSource } from "@/api/lib/case-law/redistribution";
import { DECISION_SOURCE_REDISTRIBUTION } from "@/api/lib/case-law/redistribution-sql";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { fixtureWorkVersionIds } from "@/api/tests/helpers/decision-work-oracle";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const DB_TEST_TIMEOUT_MS = 240_000;
const sourceId = createSafeId<"caseLawSource">();

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

beforeAll(
  async () => {
    client = await createTestPglite();
    db = drizzle({ client });
    await db
      .insert(caseLawSources)
      .values(caseLawSourceRow({ id: sourceId, adapterKey: "type-walk" }));
  },
  DB_TEST_TIMEOUT_MS, // timeout: the test database installs the migrated schema once.
);

afterAll(async () => {
  await client.close();
});

type Tx = CaseLawPublicReadTransaction;
type Query = { country: string; decisionType: string };

const oracleSibling = alias(publishedCaseLawDecisions, "oracle_sibling");

/**
 * The listing walk before the type ranges, kept only as this test's oracle:
 * the band's own range with every row's type tested by the type filter.
 */
const filteredWalkOracle = async (
  tx: Tx,
  query: Query,
  sort: DecisionListSort,
  band: DecisionDateBand,
  position: DecisionDatePosition | undefined,
  take: number,
  offset: number,
) => {
  const groupedRows = await tx
    .select({
      id: publishedCaseLawDecisions.id,
      languageGroupKey: publishedCaseLawDecisions.languageGroupKey,
      language: publishedCaseLawDecisions.language,
    })
    .from(publishedCaseLawDecisions)
    .innerJoin(
      caseLawSources,
      eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
    )
    .where(
      and(
        redistributableCaseLawSource,
        sql`${publishedCaseLawDecisions.languageGroupKey} IS NOT NULL`,
      ),
    );
  const versionIds = [
    ...Map.groupBy(groupedRows, (row) => row.languageGroupKey),
  ].flatMap(([key, rows]) => (key === null ? [] : fixtureWorkVersionIds(rows)));
  const columns = {
    decisionDate: publishedCaseLawDecisions.decisionDate,
    id: publishedCaseLawDecisions.id,
  };
  const readingLanguages = parseCaseLawReadingLanguages(undefined);
  const earlierSibling = tx
    .select({ id: oracleSibling.id })
    .from(oracleSibling)
    .where(
      and(
        versionIds.length === 0
          ? sql`false`
          : and(
              inArray(publishedCaseLawDecisions.id, versionIds),
              inArray(oracleSibling.id, versionIds),
            ),
        eq(
          oracleSibling.languageGroupKey,
          publishedCaseLawDecisions.languageGroupKey,
        ),
        sql`(${languageVersionRankSql(oracleSibling, readingLanguages)}, ${oracleSibling.createdAt}, ${oracleSibling.id}) < (${languageVersionRankSql(publishedCaseLawDecisions, readingLanguages)}, ${publishedCaseLawDecisions.createdAt}, ${publishedCaseLawDecisions.id})`,
        ...decisionFilterConditions(query, oracleSibling),
      ),
    )
    .limit(1);
  return await tx
    .select({
      id: publishedCaseLawDecisions.id,
      decisionDate: publishedCaseLawDecisions.decisionDate,
    })
    .from(publishedCaseLawDecisions)
    .innerJoin(
      caseLawSources,
      eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
    )
    .where(
      and(
        eq(
          publishedCaseLawDecisions.sourceRedistribution,
          DECISION_SOURCE_REDISTRIBUTION.allowed,
        ),
        redistributableCaseLawSource,
        ...decisionFilterConditions(query, publishedCaseLawDecisions),
        decisionDateBandSql(band, columns.decisionDate),
        ...(position === undefined
          ? []
          : [decisionDateBandAfterSql({ order: sort, position, columns })]),
        not(sql`exists (${earlierSibling} offset 0)`),
      ),
    )
    .orderBy(...decisionDateBandOrderBySql(sort, columns))
    .limit(take)
    .offset(offset);
};

/** Publishers' spellings: known kinds in any casing, unknown words, none. */
const STATED = [
  "rozsudek",
  "Rozsudek",
  "ROZS.",
  "rozsudok",
  "usnesení",
  "USN.",
  "Beschluss",
  "nález",
  "Nález",
  "přípis",
  "Neznámý typ",
] as const;
const REQUESTED = [
  "judgment",
  "order",
  "finding",
  "other",
  "rozsudek",
  "USNESENÍ",
  "neznámý typ",
] as const;

const decisionArbitrary = fc.record({
  country: fc.constantFrom("CZE", "SVK"),
  language: fc.constantFrom("cs", "en"),
  group: fc.option(fc.nat(4), { nil: null }),
  // A few dates, so ties are broken by id; null is the undated band.
  day: fc.option(fc.nat(3), { nil: null }),
  stated: fc.option(fc.constantFrom(...STATED), { nil: null }),
});

const ids = (rows: readonly { id: string }[]) => rows.map(({ id }) => id);

type WalkCase = {
  tx: Tx;
  query: Query;
  sort: DecisionListSort;
  band: DecisionDateBand;
};

/**
 * One page by number, each way it can be read: both statements of a typed
 * band and the read that picks between them. The ranges are exact; the
 * capped walk is exact whenever it fills the page, and otherwise only says so.
 */
const expectOffsetPage = async (
  { tx, query, sort, band }: WalkCase,
  expected: readonly string[],
  take: number,
  offset: number,
) => {
  const page = expected.slice(offset, offset + take);
  const options = { query, sort, band, take, offset, position: undefined, tx };
  const ranges = ids(
    await listDecisionsPageQuery({ ...options, typeWalk: "ranges" }),
  );
  const capped = ids(
    await listDecisionsPageQuery({ ...options, typeWalk: "capped" }),
  );
  expect(ranges).toEqual(page);
  if (capped.length === take) {
    expect(capped).toEqual(page);
  }
  expect(ids(await readDecisionBandPage(options))).toEqual(page);
  if (offset > 0) {
    expect(
      await readDecisionBandRowsAhead({
        query,
        sort,
        band,
        offset,
        position: undefined,
        tx,
      }),
    ).toBe(Math.min(offset, expected.length));
  }
};

test(
  "the typed walk lists what the filtered walk lists, page by page, by cursor and by offset",
  async () => {
    await assertProperty(
      "the typed walk lists what the filtered walk lists, page by page, by cursor and by offset",
      fc.asyncProperty(
        fc.array(decisionArbitrary, { minLength: 1, maxLength: 40 }),
        fc.constantFrom(...REQUESTED),
        fc.constantFrom(...DECISION_LIST_SORTS),
        fc.integer({ min: 1, max: 5 }),
        fc.nat(6),
        async (decisions, decisionType, sort, pageSize, offset) => {
          await db.execute(sql`DELETE FROM case_law_decisions`);
          await db.execute(sql`
            INSERT INTO case_law_decisions
              (id, source_id, case_number, court, country, language,
               language_group_key, decision_type, decision_date)
            SELECT gen_random_uuid(), ${sourceId}::uuid, '1 Cdo ' || ordinality || '/2020',
              'Nejvyšší soud', row ->> 'country', row ->> 'language',
              row ->> 'group', row ->> 'stated',
              (row ->> 'date')::date
            FROM jsonb_array_elements(${JSON.stringify(
              decisions.map((decision) => ({
                country: decision.country,
                language: decision.language,
                group:
                  decision.group === null
                    ? null
                    : `group:${String(decision.group)}`,
                stated: decision.stated,
                date:
                  decision.day === null
                    ? null
                    : `2020-01-0${String(decision.day + 1)}`,
              })),
            )}::text::jsonb) WITH ORDINALITY AS listed(row, ordinality)
          `);
          // SAFETY: the test handle supplies the select surface the read uses.
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test handle stands in for a transaction
          const tx = db as unknown as Tx;
          const query = { country: "CZE", decisionType };
          for (const band of DECISION_DATE_BANDS) {
            // db-await-in-loop: two bands, each compared whole.
            const expected = ids(
              await filteredWalkOracle(
                tx,
                query,
                sort,
                band,
                undefined,
                1000,
                0,
              ),
            );
            // Page by cursor: each page resumes after the last row listed.
            const paged: string[] = [];
            let position: DecisionDatePosition | undefined;
            for (let page = 0; page <= expected.length; page += 1) {
              // db-await-in-loop: pages follow one another by cursor.
              const rows = await readDecisionBandPage({
                query,
                sort,
                band,
                take: pageSize,
                position,
                tx,
              });
              paged.push(...ids(rows));
              const last = rows.at(-1);
              if (rows.length < pageSize || last === undefined) {
                break;
              }
              position = decisionDatePositionOf({
                decisionDate: last.decisionDate,
                id: String(last.id),
              });
            }
            expect(paged).toEqual(expected);
            // db-await-in-loop: one page by number per band, read each way.
            await expectOffsetPage(
              { tx, query, sort, band },
              expected,
              pageSize,
              offset,
            );
          }
        },
      ),
      { numRuns: 120 },
    );
  },
  DB_TEST_TIMEOUT_MS, // timeout: every generated corpus is written and walked page by page on the test database.
);

/**
 * A band of newest-first judgments and orders where the page's last judgment
 * is the `at`-th row of the band's walk.
 */
const seedJudgmentAt = async (take: number, at: number) => {
  await db.execute(sql`DELETE FROM case_law_decisions`);
  await db.execute(sql`
    INSERT INTO case_law_decisions (id, source_id, case_number, court, country, language, decision_type, decision_date)
    SELECT gen_random_uuid(), ${sourceId}::uuid, i::text, 'c', 'CZE', 'cs',
      CASE WHEN i < ${take} OR i = ${at} OR i > ${at} + 2 THEN 'Rozsudek' ELSE 'usnesení' END,
      DATE '2020-01-01' + (1000 - i)
    FROM generate_series(1, ${at} + 6) AS i
  `);
};

test.each([
  { name: "at the cap", offset: 0, past: 0, fills: true },
  { name: "one past the cap", offset: 0, past: 1, fills: false },
  { name: "at the cap, after an offset", offset: 2, past: 0, fills: true },
  {
    name: "one past the cap, after an offset",
    offset: 2,
    past: 1,
    fills: false,
  },
])(
  "the capped walk fills the page only when its last row lies within the cap: %o",
  async ({ offset, past, fills }) => {
    const take = 3;
    const needed = take + offset;
    await seedJudgmentAt(
      needed,
      needed * DECISION_TYPE_CAPPED_WALK_PAGES + past,
    );
    // SAFETY: the test handle supplies the select surface the read uses.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test handle stands in for a transaction
    const tx = db as unknown as Tx;
    const walk = {
      tx,
      query: { country: "CZE", decisionType: "judgment" },
      sort: "newest" as const,
      band: "dated" as const,
    };
    const expected = ids(
      await filteredWalkOracle(
        tx,
        walk.query,
        walk.sort,
        walk.band,
        undefined,
        1000,
        0,
      ),
    );
    const capped = await listDecisionsPageQuery({
      ...walk,
      take,
      offset,
      position: undefined,
      typeWalk: "capped",
    });
    expect(capped.length === take).toBe(fills);
    await expectOffsetPage(walk, expected, take, offset);
  },
);

test("the oracle is not vacuous: a judgment filter lists judgments of every casing", async () => {
  await db.execute(sql`DELETE FROM case_law_decisions`);
  await db.execute(sql`
    INSERT INTO case_law_decisions (id, source_id, case_number, court, country, language, decision_type, decision_date)
    VALUES
      (gen_random_uuid(), ${sourceId}::uuid, '1', 'c', 'CZE', 'cs', 'Rozsudek', DATE '2020-01-01'),
      (gen_random_uuid(), ${sourceId}::uuid, '2', 'c', 'CZE', 'cs', 'ROZS.', DATE '2020-01-02'),
      (gen_random_uuid(), ${sourceId}::uuid, '3', 'c', 'CZE', 'cs', 'usnesení', DATE '2020-01-03')
  `);
  // SAFETY: the test handle supplies the select surface the read uses.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test handle stands in for a transaction
  const tx = db as unknown as Tx;
  const rows = await listDecisionsPageQuery({
    query: { country: "CZE", decisionType: "judgment" },
    sort: "newest",
    band: "dated",
    take: 10,
    position: undefined,
    tx,
  });
  expect(rows.map((row) => row.caseNumber)).toEqual(["2", "1"]);
});
