/**
 * What the list pays to tell an ended Work from one whose latest version has
 * an inconsistent window. Almost no Work holds such a version, so for an ended
 * row the check may walk the index entries of its Work's versions and read
 * none of the versions; and it must answer as the plain rule over all of them.
 */
import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import {
  LEGISLATION_EXPRESSION_KINDS,
  LEGISLATION_IDENTITY_MODES,
  LEGISLATION_WINDOW_DISPOSITIONS,
} from "@stll/api-contract/legislation-expression";
import { compareCodeUnit } from "@stll/collation";

import { legislationDocuments } from "@/api/db/schema";
import { LEGISLATION_WRITER_CONTRACT } from "@/api/handlers/legislation/ingestion";
import {
  buildListStatutesQuery,
  listValidity,
} from "@/api/handlers/legislation/list";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  isInconsistentWindowGapAt,
  legislationVersionRowAt,
} from "@/api/lib/legal-search/legislation-validity-window";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";
import {
  explainRoot,
  indexedAccessPaths,
} from "@/api/tests/query-plans/plan-walker";
import { vacuumUntilAllVisible } from "@/api/tests/query-plans/visibility";

const SEED_TIMEOUT_MS = 120_000;
const SOURCE_ID = "00000000-0000-7000-8000-000000000001";
/** The paired versions share openings, so the publisher names each of them. */
const PAIRED_SOURCE_ID = "00000000-0000-7000-8000-000000000002";
const AS_OF = sql`DATE '2020-01-01'`;

const ENDED_WORKS = 2000;
const VERSIONS = 5;
/** Every hundredth ended Work closes with an inconsistent version. */
const GAP_EVERY = 100;
const LONG_WORK = "/eli/cz/sb/1999/1";
const LONG_WORK_VERSIONS = 200;
const VERSION_INDEX = "legislation_documents_eli_version_eligibility_idx";

/** The paired Works' listed wording: the day it opens, where it states one. */
const LISTED_FROM = "2005-01-01";
const LISTED_TO = "2006-01-01";

/** The rule read plainly: any version of the Work that names the gap. */
const gapOverEveryVersion = (asOf: SQL): SQL => sql`coalesce((
  SELECT bool_or(${isInconsistentWindowGapAt(legislationVersionRowAt("work"), asOf)})
  FROM legislation_documents AS work
  WHERE work.source_id = ${legislationDocuments.sourceId}
    AND work.eli = ${legislationDocuments.eli}
    AND work.language = ${legislationDocuments.language}
), false)`;

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

// timeout: an embedded Postgres takes the schema and some 40,000 versions.
beforeAll(
  async () => {
    client = await createTestPglite();
    db = drizzle({ client });
    await db.execute(sql`
      INSERT INTO legislation_sources
        (id, adapter_key, name, expression_namespace, identity_mode)
      VALUES
        (${SOURCE_ID}::uuid, 'list-window-gap', 'List window gap', NULL,
          ${LEGISLATION_IDENTITY_MODES.legacy}),
        (${PAIRED_SOURCE_ID}::uuid, 'list-window-gap-pairs', 'Paired versions',
          'gap', ${LEGISLATION_IDENTITY_MODES.publisher})
    `);
    // Ended Works: consecutive yearly windows, the last closed in 2015.
    await db.execute(sql`
      INSERT INTO legislation_documents
        (id, source_id, eli, title, country, language, expression_kind,
         version_valid_from, version_valid_to, window_disposition,
         window_disposition_basis)
      SELECT md5('ended/' || work || '/' || version)::uuid, ${SOURCE_ID}::uuid,
        '/eli/cz/sb/2005/' || work,
        'Ended act ' || work, 'CZE', 'cs', 'consolidation',
        make_date(2010 + version, 1, 1),
        CASE WHEN gap THEN NULL ELSE make_date(2011 + version, 1, 1) END,
        CASE WHEN gap THEN 'invalid-window' ELSE 'effective' END,
        CASE WHEN gap THEN 'missing-end' END
      FROM generate_series(1, ${ENDED_WORKS}) AS works(work)
      CROSS JOIN generate_series(0, ${VERSIONS - 1}) AS versions(version)
      CROSS JOIN LATERAL (
        SELECT version = ${VERSIONS - 1} AND work % ${GAP_EVERY} = 0 AS gap
      ) AS closing
    `);
    await db.execute(sql`
      INSERT INTO legislation_documents
        (id, source_id, eli, title, country, language, expression_kind,
         version_valid_from, version_valid_to)
      SELECT md5('long/' || version)::uuid, ${SOURCE_ID}::uuid, ${LONG_WORK}, 'Long act',
        'CZE', 'cs', 'consolidation', DATE '2000-01-01' + version,
        DATE '2000-01-02' + version
      FROM generate_series(0, ${LONG_WORK_VERSIONS - 1}) AS versions(version)
    `);
    // Beside one ended wording, dated or not, every pair of versions over
    // opening, disposition and kind; and every version beside an inconsistent
    // one in another language. In another country, so the cost tests miss them.
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT set_config('stella.legislation_writer_contract', ${LEGISLATION_WRITER_CONTRACT}, true)`,
      );
      await tx.execute(sql`
        WITH variants AS (
          SELECT row_number() OVER ()::integer AS n, opening, disposition, kind
          FROM unnest(ARRAY[NULL, '2001-01-01', ${LISTED_FROM}, '2010-01-01', '2030-01-01']::date[]) AS openings(opening)
          CROSS JOIN unnest(ARRAY[${sql.join(
            LEGISLATION_WINDOW_DISPOSITIONS.map((value) => sql`${value}`),
            sql`, `,
          )}]::text[]) AS dispositions(disposition)
          CROSS JOIN unnest(ARRAY[${sql.join(
            LEGISLATION_EXPRESSION_KINDS.map((value) => sql`${value}`),
            sql`, `,
          )}]::text[]) AS kinds(kind)
        ), works AS (
          SELECT '/eli/sk/zz/2005/' || coalesce(listed::text, 'undated') || '/'
              || one.n || '-' || other.n || '-' || other_language AS eli,
            listed, one.n AS one, other.n AS other, other_language
          FROM unnest(ARRAY[NULL, ${LISTED_FROM}]::date[]) AS listings(listed)
          CROSS JOIN unnest(ARRAY['sk', 'hu']) AS languages(other_language)
          CROSS JOIN variants AS one
          JOIN variants AS other ON CASE other_language
            WHEN 'sk' THEN one.n <= other.n
            ELSE other.disposition = 'invalid-window'
          END
        ), versions AS (
          SELECT eli, 0 AS position, 'sk' AS language, listed AS opening,
            ${LISTED_TO}::date AS closing, 'effective' AS disposition,
            'consolidation' AS kind
          FROM works
          UNION ALL
          SELECT eli, 1, 'sk', opening, NULL, disposition, kind
          FROM works JOIN variants ON variants.n = one
          UNION ALL
          SELECT eli, 2, other_language, opening, NULL, disposition, kind
          FROM works JOIN variants ON variants.n = other
        )
        INSERT INTO legislation_documents
          (id, source_id, eli, title, country, language, expression_kind,
           version_valid_from, version_valid_to, window_disposition,
           window_disposition_basis, publisher_expression_id)
        SELECT md5(eli || '/' || position)::uuid, ${PAIRED_SOURCE_ID}::uuid, eli,
          'Paired act', 'SVK', language, kind, opening, closing, disposition,
          CASE disposition
            WHEN 'invalid-window' THEN 'missing-end'
            WHEN 'never-in-force' THEN 'publisher-flag'
            WHEN 'withdrawn' THEN 'publisher-unlisted'
          END,
          'gap:' || eli || '/' || position
        FROM versions
      `);
    });
    // The versions of a Work arrive over years, so they lie on pages apart.
    // The ids are digests, so ordering the table by them scatters each Work.
    await db.execute(
      sql`CLUSTER legislation_documents USING legislation_documents_pkey`,
    );
    await vacuumUntilAllVisible({ db, table: "legislation_documents" });
    await db.execute(sql`ANALYZE legislation_sources`);
  },
  { timeout: SEED_TIMEOUT_MS },
);

afterAll(async () => {
  await client.close();
});

type PlanNode = Record<string, unknown>;

const planNodes = (node: PlanNode): PlanNode[] => {
  const children = node["Plans"];
  if (children === undefined) {
    return [node];
  }
  if (!isUnknownArray(children) || !children.every(isRecord)) {
    return panic("The list plan has malformed children");
  }
  return [node, ...children.flatMap(planNodes)];
};

const numberField = (node: PlanNode, field: string): number => {
  const value = node[field] ?? 0;
  return typeof value === "number"
    ? value
    : panic(`The list plan field ${field} is not a number`);
};

/** The names the gap check reads the versions under. */
const GAP_ALIASES: readonly string[] = ["work", "gap_later"];

/** A scan's name in the query: Postgres numbers a repeated one, `work_1`. */
const aliasOf = (node: PlanNode): string => {
  const alias = node["Alias"];
  return typeof alias === "string" ? alias.replace(/_\d+$/u, "") : "";
};

/** Scans of a Work's versions, those that ran at least once. */
type Cost = {
  /** Answered from the covering version index alone. */
  probes: PlanNode[];
  /** Every other one, whatever its kind. */
  reads: PlanNode[];
  buffers: number;
};

const costOf = async (statement: SQL): Promise<Cost> => {
  const root = explainRoot(
    await db.execute(sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement}`),
  );
  const covered = new Set(
    indexedAccessPaths(root, "legislation_documents", {
      accessKind: "index-only",
    })
      .filter(({ branches }) =>
        branches.every(({ indexName }) => indexName === VERSION_INDEX),
      )
      .map(({ node }) => node),
  );
  const scans = planNodes(root).filter(
    (node) =>
      GAP_ALIASES.includes(aliasOf(node)) &&
      numberField(node, "Actual Loops") > 0,
  );
  return {
    probes: scans.filter((node) => covered.has(node)),
    reads: scans.filter((node) => !covered.has(node)),
    buffers:
      numberField(root, "Shared Hit Blocks") +
      numberField(root, "Shared Read Blocks"),
  };
};

/** An answer once per Work: over its first wording. */
const countOf = (answer: SQL, works: SQL): SQL => sql`
  SELECT count(*) FILTER (WHERE ${answer})::integer
  FROM ${legislationDocuments}
  WHERE ${works}
`;
const listedAsUnknown = sql`${listValidity(AS_OF)} = 'unknown'`;

const LONG_WORK_ROW = sql`${legislationDocuments.eli} = ${LONG_WORK}
  AND ${legislationDocuments.versionValidFrom} = DATE '2000-01-01'`;
const ENDED_WORK_ROWS = sql`${legislationDocuments.country} = 'CZE'
  AND ${legislationDocuments.versionValidFrom} = DATE '2010-01-01'`;

test("answers as the rule over every version, for every pair of versions", async () => {
  for (const day of ["2000-01-01", "2004-01-01", "2020-01-01", "2031-01-01"]) {
    const asOf = sql`${day}::date`;
    const { versionValidFrom: from, versionValidTo: to } = legislationDocuments;
    const answers = executedRows(
      await db.execute(sql`
        SELECT count(*) FILTER (WHERE listed = 'unknown')::integer AS gaps,
          count(*) FILTER (WHERE listed = 'ended')::integer AS ended,
          count(*) FILTER (WHERE listed IS DISTINCT FROM ruled)::integer AS differing
        FROM (
          SELECT ${listValidity(asOf)} AS listed,
            CASE
              WHEN coalesce(${from} <= ${asOf}, true) AND ${asOf} < ${to}
                THEN 'in-force'
              WHEN ${gapOverEveryVersion(asOf)} THEN 'unknown'
              ELSE 'ended'
            END AS ruled
          FROM ${legislationDocuments}
          WHERE ${legislationDocuments.country} = 'SVK'
            AND ${legislationDocuments.publisherExpressionId} LIKE '%/0'
        ) AS answers
      `),
    ).at(0);
    expect(answers).toMatchObject({ differing: 0 });
    // Neither answer may win by default.
    expect(isRecord(answers) ? Number(answers["gaps"]) : 0).toBeGreaterThan(0);
    expect(isRecord(answers) ? Number(answers["ended"]) : 0).toBeGreaterThan(0);
  }
});

test("of versions opening the same day the ids decide, either way", async () => {
  const answers = executedRows(
    await db.execute(sql`
      SELECT DISTINCT ${listValidity(AS_OF)} AS validity
      FROM ${legislationDocuments}
      WHERE ${legislationDocuments.country} = 'SVK'
        AND ${legislationDocuments.publisherExpressionId} LIKE '%/0'
        AND ${legislationDocuments.versionValidFrom} = ${LISTED_FROM}::date
        AND NOT EXISTS (
          SELECT 1 FROM legislation_documents AS beside
          WHERE beside.eli = ${legislationDocuments.eli}
            AND beside.version_valid_from IS DISTINCT FROM ${LISTED_FROM}::date
        )
        AND EXISTS (
          SELECT 1 FROM legislation_documents AS beside
          WHERE beside.eli = ${legislationDocuments.eli}
            AND beside.language = ${legislationDocuments.language}
            AND beside.window_disposition = 'invalid-window'
            AND beside.expression_kind = 'consolidation'
        )
      ORDER BY validity
    `),
  );
  expect(answers).toEqual([{ validity: "ended" }, { validity: "unknown" }]);
});

test(`a Work of ${LONG_WORK_VERSIONS} versions without a gap reads none of them`, async () => {
  const plain = await costOf(
    countOf(gapOverEveryVersion(AS_OF), LONG_WORK_ROW),
  );
  const listed = await costOf(countOf(listedAsUnknown, LONG_WORK_ROW));
  expect(listed.reads).toEqual([]);
  expect(listed.probes).toHaveLength(1);
  expect(listed.probes[0]).toMatchObject({ "Heap Fetches": 0 });
  expect(listed.buffers).toBeLessThanOrEqual(plain.buffers / 4);
});

test("over many ended Works only those with an inconsistent version are read", async () => {
  const idle = await costOf(countOf(sql`false`, ENDED_WORK_ROWS));
  const plain = await costOf(
    countOf(gapOverEveryVersion(AS_OF), ENDED_WORK_ROWS),
  );
  const listed = await costOf(countOf(listedAsUnknown, ENDED_WORK_ROWS));
  const { probes, reads } = listed;
  expect(probes).toHaveLength(1);
  expect(probes[0]).toMatchObject({
    "Actual Loops": ENDED_WORKS,
    "Heap Fetches": 0,
  });
  // The plain rule runs once per Work with such a version, and looks for a
  // later one once: loops are exact where rows per loop are rounded.
  expect(reads.map(aliasOf).toSorted(compareCodeUnit)).toEqual([
    "gap_later",
    "work",
  ]);
  for (const node of reads) {
    expect(node["Actual Loops"]).toBe(ENDED_WORKS / GAP_EVERY);
  }
  expect(listed.buffers - idle.buffers).toBeLessThanOrEqual(
    (plain.buffers - idle.buffers) / 2,
  );
});

test("the list filtered by ended names every ended Work and no Work with a gap", async () => {
  const elis = await transactionScopedDb(db)(async (tx) => {
    const rows = await buildListStatutesQuery(tx, {
      country: "CZE",
      query: { validity: "ended" },
      limit: ENDED_WORKS + 1,
      cursor: null,
      asOf: AS_OF,
    });
    return rows.map(({ eli }) => eli);
  });
  const ended = Array.from({ length: ENDED_WORKS }, (_, index) => index + 1)
    .filter((work) => work % GAP_EVERY !== 0)
    .map((work) => `/eli/cz/sb/2005/${work}`);
  expect(elis.toSorted(compareCodeUnit)).toEqual(
    [...ended, LONG_WORK].toSorted(compareCodeUnit),
  );
});
