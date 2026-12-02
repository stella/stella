import type { PGlite } from "@electric-sql/pglite";
import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import {
  DECISION_LIST_SORTS,
  type DecisionListSort,
} from "@stll/api-contract/search";
import { compareCodeUnit } from "@stll/collation";

import { caseLawSources } from "@/api/db/schema";
import {
  type DecisionTypeWalk,
  listDecisionsPageQuery,
} from "@/api/handlers/case-law/decisions/list";
import { createSafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import { CASE_LAW_LISTED_DECISION_TYPE_DATE_INDEX } from "@/api/lib/case-law/decision-type-index";
import {
  decisionTypeFilter,
  decisionTypeKeysOf,
} from "@/api/lib/case-law/decision-type-kind";
import { CASE_LAW_LISTED_DATE_INDEXES } from "@/api/lib/case-law/redistribution-sql";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { planLines } from "@/api/tests/helpers/explain-plan";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

const DECISIONS = 6000;
const DB_TEST_TIMEOUT_MS = 120_000;
const sourceId = createSafeId<"caseLawSource">();

let client: PGlite;
let db: ReturnType<typeof drizzle>;

/** A spelling no kind claims: a filter on it is matched as stated. */
const UNMAPPED_TYPE = "Zvláštní rozhodnutí";

/**
 * A home country whose listable decisions are almost all one judgment
 * spelling, with a handful of a rare kind's spelling and of one no kind
 * claims, and statistics from a real ANALYZE, as production's own are.
 */
beforeAll(
  async () => {
    client = await createTestPglite();
    db = drizzle({ client });
    await db
      .insert(caseLawSources)
      .values([
        caseLawSourceRow({ adapterKey: "type-walk", id: sourceId, name: "t" }),
      ]);
    await db.execute(sql`
      INSERT INTO case_law_decisions
        (id, source_id, case_number, court, country, language,
         language_group_key, decision_type, decision_date)
      SELECT gen_random_uuid(), ${sourceId}::uuid, i || ' Cdo ' || i || '/2020',
        'Nejvyšší soud',
        CASE WHEN i % 4 = 0 THEN 'SVK' ELSE 'CZE' END, 'cs',
        CASE WHEN i % 4 = 1 THEN NULL ELSE 'group:' || (i / 3)::text END,
        CASE WHEN i % 1000 = 7 THEN 'Nález' WHEN i % 1000 = 11 THEN ${UNMAPPED_TYPE}
          WHEN i % 2 = 0 THEN 'Rozsudek' ELSE 'usnesení' END,
        CASE WHEN i % 5 = 4 THEN NULL ELSE DATE '2020-01-01' + (i % 97) END
      FROM generate_series(1, ${DECISIONS}::int) AS i
    `);
    await db.execute(sql`ANALYZE case_law_decisions`);
    await db.execute(sql`ANALYZE case_law_sources`);
  },
  DB_TEST_TIMEOUT_MS, // timeout: the test database installs the migrated schema and seeds the corpus once.
);

afterAll(async () => {
  await client.close();
});

/**
 * The plan nodes above one line of an `EXPLAIN`, nearest first: each line
 * above it that opens a node less indented than the last one taken.
 */
const ancestorNodes = (lines: readonly string[], at: number): string[] => {
  const indentOf = (line: string) => line.search(/\S/u);
  const nodes: string[] = [];
  let indent = indentOf(lines[at] ?? "");
  for (let index = at - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? "";
    const lineIndent = indentOf(line);
    const opensNode = line.trimStart().startsWith("->") || lineIndent === 0;
    if (opensNode && lineIndent < indent) {
      nodes.push(line.trim().replace(/^->\s+/u, ""));
      indent = lineIndent;
    }
  }
  return nodes;
};

/**
 * Each read of the type index with the key its range reads, and the nodes
 * between it and the `LIMIT` that cuts its leg.
 */
const typeIndexRanges = (lines: readonly string[]) =>
  lines.flatMap((line, at) => {
    if (
      !/Index Scan(?: Backward)? using /u.test(line) ||
      !line.includes(` ${CASE_LAW_LISTED_DECISION_TYPE_DATE_INDEX} `)
    ) {
      return [];
    }
    const key =
      /lower\(\(decision_type\)::text\) = '([^']+)'::text/u.exec(
        lines[at + 1] ?? "",
      )?.[1] ?? panic("Decision type index scan has no folded key condition");
    const above = ancestorNodes(lines, at);
    const legLimit = above.indexOf("Limit");
    return [
      {
        key,
        cut: legLimit !== -1,
        leg: legLimit === -1 ? above : above.slice(0, legLimit),
      },
    ];
  });

const FILTERS = [
  { name: "common kind", decisionType: "judgment" },
  { name: "rare kind", decisionType: "finding" },
  { name: "rare stated value", decisionType: UNMAPPED_TYPE },
] as const;

/** The folded types a filter's ranges read, as the handler resolves them. */
const typeKeysOf = (decisionType: string): string[] => {
  const filter = decisionTypeFilter(decisionType);
  return filter.type === "kind"
    ? decisionTypeKeysOf(filter.kind)
    : [filter.stated.toLowerCase()];
};

/** The plan of one statement of a typed page, as the public reader reads it. */
const readerPlan = async (
  decisionType: string,
  sort: DecisionListSort,
  typeWalk: DecisionTypeWalk,
): Promise<string[]> =>
  await withPublicLawReaderRole(db, async (roleTx) => {
    // SAFETY: the role transaction supplies the select surface the read uses.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test handle stands in for a transaction
    const tx = roleTx as unknown as CaseLawPublicReadTransaction;
    const query = listDecisionsPageQuery({
      query: { country: "CZE", decisionType },
      sort,
      band: "dated",
      take: 21,
      position: undefined,
      typeWalk,
      tx,
    });
    return planLines(
      await roleTx.execute(sql`EXPLAIN (COSTS OFF) ${query.getSQL()}`),
    );
  });

const FILTER_SORTS = FILTERS.flatMap((filter) =>
  DECISION_LIST_SORTS.map((sort) => [filter, sort] as const),
);

test.each(FILTER_SORTS)(
  "the reader's capped walk reads a %o filter's band in order and stops with the page, %s first",
  async ({ decisionType }, sort) => {
    const lines = await readerPlan(decisionType, sort, "capped");
    const plan = lines.join("\n");
    const walks = lines.flatMap((line, at) =>
      /Index Scan(?: Backward)? using /u.test(line) &&
      line.includes(` ${CASE_LAW_LISTED_DATE_INDEXES.country} `)
        ? [ancestorNodes(lines, at)]
        : [],
    );
    // One walk of the country's listing index, in its order up to the cap,
    // and the type tested on the capped rows in that same order: no sort
    // between the walk and the page's limit, so the walk stops once the page
    // holds its rows.
    expect(walks).toHaveLength(1);
    const [above = []] = walks;
    const capped = above.indexOf("Subquery Scan on capped_walk");
    expect(capped).toBeGreaterThan(0);
    expect(above[capped - 1]).toBe("Limit");
    expect(above[capped + 1]).toBe("Limit");
    expect(
      above.slice(0, capped + 2).filter((node) => node.endsWith("Sort")),
    ).toEqual([]);
    expect(plan).toContain("on case_law_sources");
    expect(plan).not.toContain(CASE_LAW_LISTED_DECISION_TYPE_DATE_INDEX);
    expect(plan).not.toContain("Seq Scan on case_law_decisions");
  },
  DB_TEST_TIMEOUT_MS, // timeout: each case explains one statement as the reader.
);

test.each(FILTER_SORTS)(
  "the reader walks a %o filter as ordered ranges of the type index, %s first",
  async ({ decisionType }, sort) => {
    const lines = await readerPlan(decisionType, sort, "ranges");
    const plan = lines.join("\n");
    const ranges = typeIndexRanges(lines);
    // Every key is its own range of the type index, named in its index
    // condition, and each leg reads its range in the index's order: no sort
    // between the range and the leg's limit, which under the sources' row
    // security is where the type key falls out of the order.
    expect(ranges.map(({ key }) => key).toSorted(compareCodeUnit)).toEqual(
      typeKeysOf(decisionType).toSorted(compareCodeUnit),
    );
    for (const { cut, leg } of ranges) {
      expect(cut).toBe(true);
      expect(leg.filter((node) => node.endsWith("Sort"))).toEqual([]);
    }
    // The leg joins the sources, whose row security is what the order works
    // around, and no leg walks the country filtering types row by row.
    expect(plan).toContain("on case_law_sources");
    expect(plan).not.toContain(CASE_LAW_LISTED_DATE_INDEXES.country);
    expect(plan).not.toContain("Seq Scan on case_law_decisions");
  },
  DB_TEST_TIMEOUT_MS, // timeout: each plan explains one range per key of the kind.
);
