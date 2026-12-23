import { PGlite } from "@electric-sql/pglite";
import { panic } from "better-result";
import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { getTableConfig, getViewConfig, PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";

import { compareCodeUnit } from "@stll/collation";

import {
  SITEMAP_LANGUAGE_GROUP_INDEX,
  SITEMAP_MONTH_INDEX,
  SITEMAP_RANGE_INDEX,
} from "@/api/db/case-law-sitemap-indexes";
import {
  caseLawDecisions,
  caseLawSources,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import { publishedCaseLawDecisionIndexPredicateSql } from "@/api/lib/case-law/published-decisions-sql";
import { SITEMAP_RANGE_ROWS_CEILING } from "@/api/lib/case-law/sitemap-shard-budget";
import { sitemapMonthCountSql } from "@/api/lib/case-law/sitemap-shard-refresh";
import {
  getShardConditions,
  readSitemapDecisionAlternates,
  SITEMAP_DECISION_ALTERNATES_ORDER,
  SITEMAP_SHARD_DECISIONS_ORDER,
  sitemapDecisionAlternatesOfGroup,
  sitemapDecisionAlternatesOfGroups,
  sitemapShardDecisionsQuery,
} from "@/api/lib/case-law/sitemap-shard-render";
import { boundedReadLimit } from "@/api/lib/db/read-bounded";
import { LIMITS } from "@/api/lib/limits";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  explainRoot,
  indexedAccessPaths,
} from "@/api/tests/query-plans/plan-walker";
import { vacuumUntilAllVisible } from "@/api/tests/query-plans/visibility";

/**
 * A month of a country's decisions, each probing its language group. The
 * plan registry's synthetic profile keeps partial indexes at their seed size,
 * so this measures the heap rows a read visits on real rows: every row of a
 * scan that reads the heap, and each heap fetch of an index-only scan.
 */

const COUNTRY = "CZE";
const SOURCE_ID = "00000000-0000-7000-8000-000000000001";
const MONTH = { country: COUNTRY, year: "2020", month: "03" } as const;
const ROWS = 40_000;
/** One decision in this many falls in the month, as a month is a small part of a country. */
const MONTH_SHARE = 20;
const ROWS_IN_MONTH = ROWS / MONTH_SHARE;

type PlanNode = Record<string, unknown>;

const planNodes = (node: PlanNode): PlanNode[] => {
  const children = node["Plans"];
  if (children === undefined) {
    return [node];
  }
  if (!isUnknownArray(children) || !children.every(isRecord)) {
    return panic("Sitemap plan children are malformed");
  }
  return [node, ...children.flatMap(planNodes)];
};

const countField = (node: PlanNode, field: string): number => {
  const value = node[field] ?? 0;
  return typeof value === "number"
    ? value
    : panic(`Sitemap plan field ${field} is not a number`);
};

const isDecisionScan = (node: PlanNode): boolean =>
  node["Relation Name"] === "case_law_decisions";

/** Heap rows a scan of the decisions visited, over all its loops. */
const heapRowsVisited = (node: PlanNode): number => {
  const loops = countField(node, "Actual Loops");
  // Only an index-only scan reports heap fetches.
  return node["Heap Fetches"] !== undefined
    ? countField(node, "Heap Fetches") * loops
    : (countField(node, "Actual Rows") +
        countField(node, "Rows Removed by Filter") +
        countField(node, "Rows Removed by Index Recheck")) *
        loops;
};

const ALTERNATES_PER_GROUP = LIMITS.caseLawLanguageAlternatesPerGroupMax;

/** The decisions table, its published view and one source, empty of decisions. */
const createCorpus = async (client: PGlite) => {
  for (const table of [caseLawSources, caseLawDecisions]) {
    const { columns, name } = getTableConfig(table);
    const declared = columns.map(
      (column) => `"${column.name}" ${column.getSQLType()}`,
    );
    await client.exec(`CREATE TABLE ${name} (${declared.join(", ")})`);
  }
  const db = drizzle({ client });
  const view = getViewConfig(publishedCaseLawDecisions);
  await db.execute(
    sql`CREATE VIEW ${sql.identifier(view.name)} AS (${sql.raw(
      new PgDialect().sqlToQuery(
        view.query ?? panic("Declared view must include a query"),
      ).sql,
    )})`,
  );
  await db.execute(sql`
    INSERT INTO case_law_sources (id, adapter_key, name)
    VALUES (${SOURCE_ID}::uuid, 'sitemap-plan', 'Sitemap plan fixture')
  `);
  return db;
};

/** The statement `readSitemapDecisionAlternates` sends for `languageGroupKeys`. */
const alternatesStatement = (
  tx: CaseLawPublicReadTransaction,
  languageGroupKeys: readonly string[],
) =>
  sitemapDecisionAlternatesOfGroups(tx, {
    languageGroupKeys,
    ofGroup: sitemapDecisionAlternatesOfGroup(tx, COUNTRY)
      .orderBy(...SITEMAP_DECISION_ALTERNATES_ORDER)
      .limit(boundedReadLimit(ALTERNATES_PER_GROUP)),
    perGroup: boundedReadLimit(ALTERNATES_PER_GROUP),
  });

// timeout: an embedded Postgres seeds 40,000 rows and builds and vacuums their indexes twice.
test("a sitemap month count reads no heap, and a shard read only its own decisions", async () => {
  const client = new PGlite();
  try {
    const db = await createCorpus(client);
    // Rows of a month sit apart on the heap, as they arrive across its years:
    // every tenth decision shares a group with one in another language.
    await db.execute(sql`
      INSERT INTO case_law_decisions
        (id, source_id, case_number, court, country, language, language_group_key,
         decision_date, updated_at, metadata)
      SELECT
        gen_random_uuid(),
        ${SOURCE_ID}::uuid,
        'D/' || n,
        'Court',
        ${COUNTRY},
        CASE WHEN n % 10 = 0 THEN 'en' ELSE 'cs' END,
        'group-' || CASE WHEN n % 10 = 0 THEN n - 5 ELSE n END,
        CASE WHEN n % ${MONTH_SHARE} = 0 THEN DATE '2020-03-01' + (n % 28)
          ELSE DATE '2010-01-01' + (n % 3000) END,
        TIMESTAMPTZ '2026-01-01 00:00:00+00' + n * INTERVAL '1 second',
        '{}'::jsonb
      FROM generate_series(1, ${ROWS}) AS n
    `);
    await client.exec(`
      ALTER TABLE case_law_sources ADD PRIMARY KEY (id);
      ALTER TABLE case_law_decisions ADD PRIMARY KEY (id);
    `);
    const vacuum = async () => {
      await vacuumUntilAllVisible({ db, table: "case_law_decisions" });
      await vacuumUntilAllVisible({ db, table: "case_law_sources" });
    };
    const heapRows = async (statement: SQL): Promise<number> => {
      const { sql: text, params } = new PgDialect().sqlToQuery(statement);
      const { rows } = await client.query(
        `EXPLAIN (ANALYZE, FORMAT JSON) ${text}`,
        params,
      );
      return planNodes(explainRoot(rows))
        .filter(isDecisionScan)
        .reduce((sum, node) => sum + heapRowsVisited(node), 0);
    };
    const shardConditions = getShardConditions(MONTH);
    if (!Array.isArray(shardConditions)) {
      panic("The shard fixture must be valid");
    }
    // The month is one range: it holds fewer decisions than a cut.
    const wholeMonth = { start: null, end: null };
    // The statement the render sends: the range in its index's order,
    // limited at its ceiling and the overflow probe `readBounded` adds.
    const shardStatement = () =>
      sitemapShardDecisionsQuery(
        asTestRaw<CaseLawPublicReadTransaction>(db),
        shardConditions,
        wholeMonth,
      )
        .orderBy(...SITEMAP_SHARD_DECISIONS_ORDER)
        .limit(boundedReadLimit(SITEMAP_RANGE_ROWS_CEILING));
    const shardRead = async () => await shardStatement();

    // The month's index before it carried the language group, and the group's
    // index that holds only the key.
    await client.exec(`
      CREATE INDEX before_month ON case_law_decisions
        (country, decision_date, source_id, updated_at, id)
        WHERE ${publishedCaseLawDecisionIndexPredicateSql()};
      CREATE INDEX before_group ON case_law_decisions (language_group_key)
        WHERE language_group_key IS NOT NULL;
    `);
    await vacuum();
    const month = sitemapMonthCountSql(MONTH);
    const heapRowsBefore = await heapRows(month);
    expect(heapRowsBefore).toBeGreaterThan(ROWS_IN_MONTH);
    const pageBefore = await shardRead();
    expect(pageBefore.length).toBeGreaterThan(0);

    await client.exec("DROP INDEX before_month; DROP INDEX before_group");
    const indexes = [
      SITEMAP_MONTH_INDEX,
      SITEMAP_LANGUAGE_GROUP_INDEX,
      SITEMAP_RANGE_INDEX,
    ];
    for (const { createSql } of indexes) {
      await client.exec(
        createSql.replace("CREATE INDEX CONCURRENTLY", "CREATE INDEX"),
      );
    }
    await vacuum();
    const { rows: definitions } = await client.query(
      "SELECT indexdef FROM pg_indexes WHERE indexname = ANY($1)",
      [indexes.map(({ name }) => name)],
    );
    expect(definitions).toEqual(
      expect.arrayContaining(
        indexes.map(({ name, definitionBody }) => ({
          indexdef: `CREATE INDEX ${name} ${definitionBody}`,
        })),
      ),
    );

    const heapRowsAfter = await heapRows(month);
    process.stdout.write(
      `Sitemap month heap rows: ${String(heapRowsBefore)} -> ${String(heapRowsAfter)}\n`,
    );
    expect(heapRowsAfter).toBe(0);

    const page = await shardRead();
    const pageIds = (rows: readonly { id: string }[]) =>
      rows.map(({ id }) => id).toSorted(compareCodeUnit);
    expect(pageIds(page)).toEqual(pageIds(pageBefore));
    const pageHeapRows = await heapRows(shardStatement().getSQL());
    process.stdout.write(
      `Sitemap shard heap rows: ${String(pageHeapRows)} for ${String(page.length)} URLs\n`,
    );
    // Each decision of the range is read once, a translation included; no
    // decision of another month, and no probe, reads the heap.
    expect(pageHeapRows).toBe(ROWS_IN_MONTH);

    // The shard's language alternates: one probe of the group's index per
    // group key, by the shard's country and the key.
    const { sql: alternatesText, params: alternatesParams } =
      new PgDialect().sqlToQuery(
        alternatesStatement(asTestRaw<CaseLawPublicReadTransaction>(db), [
          "group-5",
          "group-15",
        ]).getSQL(),
      );
    const { rows: alternatesPlan } = await client.query(
      `EXPLAIN (FORMAT JSON) ${alternatesText}`,
      alternatesParams,
    );
    const alternateReads = indexedAccessPaths(
      explainRoot(alternatesPlan),
      "case_law_decisions",
    ).flatMap(({ branches }) => branches);
    expect(alternateReads).toEqual([
      {
        indexName: SITEMAP_LANGUAGE_GROUP_INDEX.name,
        indexCondition: expect.stringMatching(
          /country.*=.*language_group_key/su,
        ),
      },
    ]);
  } finally {
    await client.close();
  }
}, 180_000);

test("each language group reads its own capped versions, however large another group in its batch is", async () => {
  const client = new PGlite();
  try {
    const db = await createCorpus(client);
    const crowded = "group-crowded";
    const small = "group-small";
    // The crowded group holds more versions than any group may list, ahead
    // of the small group in the batch's order; the small group holds two.
    await db.execute(sql`
      INSERT INTO case_law_decisions
        (id, source_id, case_number, court, country, language, language_group_key,
         decision_date, updated_at, metadata)
      SELECT
        gen_random_uuid(), ${SOURCE_ID}::uuid, 'D/' || n, 'Court', ${COUNTRY},
        'q' || chr(97 + n / 26) || chr(97 + n % 26), ${crowded},
        DATE '2020-03-01', TIMESTAMPTZ '2026-01-01 00:00:00+00', '{}'::jsonb
      FROM generate_series(0, ${ALTERNATES_PER_GROUP * 3}) AS n
    `);
    await db.execute(sql`
      INSERT INTO case_law_decisions
        (id, source_id, case_number, court, country, language, language_group_key,
         decision_date, updated_at, metadata)
      VALUES
        (gen_random_uuid(), ${SOURCE_ID}::uuid, 'S/1', 'Court', ${COUNTRY}, 'cs', ${small},
         DATE '2020-03-01', TIMESTAMPTZ '2026-01-01 00:00:00+00', '{}'::jsonb),
        (gen_random_uuid(), ${SOURCE_ID}::uuid, 'S/2', 'Court', ${COUNTRY}, 'en', ${small},
         DATE '2020-03-01', TIMESTAMPTZ '2026-01-01 00:00:00+00', '{}'::jsonb),
        (gen_random_uuid(), ${SOURCE_ID}::uuid, 'S/3', 'Court', 'SVK', 'sk', ${small},
         DATE '2020-03-01', TIMESTAMPTZ '2026-01-01 00:00:00+00', '{}'::jsonb)
    `);

    // Two versions of each of as many languages as a group may list: more
    // versions than the cap, but no more languages.
    const duplicated = "group-duplicated";
    await db.execute(sql`
      INSERT INTO case_law_decisions
        (id, source_id, case_number, court, country, language, language_group_key,
         decision_date, updated_at, metadata)
      SELECT
        gen_random_uuid(), ${SOURCE_ID}::uuid, 'R/' || n, 'Court', ${COUNTRY},
        CASE WHEN n % 2 = 0 THEN 'r' ELSE ' R' END
          || chr(97 + (n / 2) / 26) || chr(97 + (n / 2) % 26),
        ${duplicated},
        DATE '2020-03-01', TIMESTAMPTZ '2026-01-01 00:00:00+00', '{}'::jsonb
      FROM generate_series(0, ${ALTERNATES_PER_GROUP * 2 - 1}) AS n
    `);

    // One version more than the cap, each its own language, stored so that
    // their stored order is not their segments' order: the even versions as
    // ' Z..' (a space sorts before every letter), segment 'z..'; the odd ones
    // as 'a..'. The cap keeps the leading segments and leaves out the last.
    const mixed = "group-mixed";
    await db.execute(sql`
      INSERT INTO case_law_decisions
        (id, source_id, case_number, court, country, language, language_group_key,
         decision_date, updated_at, metadata)
      SELECT
        gen_random_uuid(), ${SOURCE_ID}::uuid, 'M/' || n, 'Court', ${COUNTRY},
        CASE WHEN n % 2 = 0 THEN ' Z' ELSE 'a' END
          || chr(97 + n / 26) || chr(97 + n % 26),
        ${mixed},
        DATE '2020-03-01', TIMESTAMPTZ '2026-01-01 00:00:00+00', '{}'::jsonb
      FROM generate_series(0, ${ALTERNATES_PER_GROUP}) AS n
    `);
    const mixedSegments = Array.from(
      { length: ALTERNATES_PER_GROUP + 1 },
      (_, n) =>
        `${n % 2 === 0 ? "z" : "a"}${String.fromCodePoint(97 + Math.floor(n / 26))}${String.fromCodePoint(97 + (n % 26))}`,
    ).toSorted(compareCodeUnit);

    const read = await readSitemapDecisionAlternates(
      asTestRaw<CaseLawPublicReadTransaction>(db),
      {
        country: COUNTRY,
        languageGroupKeys: [crowded, small, duplicated, mixed],
      },
    );
    if (read.type !== "partial") {
      return panic("Two groups hold more than the cap");
    }
    const languagesOf = (groupKey: string) =>
      read.shown
        .filter((row) => row.languageGroupKey === groupKey)
        .map(({ language }) => language);
    // The small group's versions in the shard's own country, all of them.
    expect(languagesOf(small)).toEqual(["cs", "en"]);
    // The crowded group's leading versions in (language, id) order, up to
    // the cap, and the group named as cut.
    const crowdedLanguages = languagesOf(crowded);
    expect(crowdedLanguages).toHaveLength(ALTERNATES_PER_GROUP);
    expect(crowdedLanguages).toEqual(
      crowdedLanguages.toSorted(compareCodeUnit),
    );
    expect([...read.overflowed]).toEqual([crowded, mixed]);
    // The duplicated group: one version per language segment, every
    // language listed, and the group not cut.
    const duplicatedSegments = read.shown
      .filter((row) => row.languageGroupKey === duplicated)
      .map(({ languageSegment }) => languageSegment);
    expect(duplicatedSegments).toHaveLength(ALTERNATES_PER_GROUP);
    expect(new Set(duplicatedSegments).size).toBe(ALTERNATES_PER_GROUP);
    expect(
      duplicatedSegments.every((segment) => /^r[a-z]{2}$/u.test(segment)),
    ).toBe(true);
    // The mixed group: its leading segments, the last one the cap left out.
    expect(
      read.shown
        .filter((row) => row.languageGroupKey === mixed)
        .map(({ languageSegment }) => languageSegment),
    ).toEqual(mixedSegments.slice(0, ALTERNATES_PER_GROUP));
  } finally {
    await client.close();
  }
});
