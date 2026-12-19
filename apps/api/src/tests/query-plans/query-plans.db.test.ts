import type { PGlite } from "@electric-sql/pglite";
import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { compareCodeUnit } from "@stll/collation";
import { writeRegeneratedFile } from "@stll/test-kit";

import { databaseRelations } from "@/api/db/database-relations";
import type { Transaction } from "@/api/db/root";
import { caseLawDecisions } from "@/api/db/schema";
import { CITATION_SUMMARY_SCAN_LIMIT } from "@/api/handlers/case-law/decisions/citation-graph";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  DOCUMENT_OPEN_OUTSTANDING_DATE_INDEX,
  DOCUMENT_OPEN_OUTSTANDING_INDEX,
} from "@/api/lib/legal-search/sk-document-outstanding-index";
import { pendingDeferredDocumentSql } from "@/api/lib/legal-search/sk-document-pending-sql";
import { PUBLIC_LAW_SHARED_QUERY } from "@/api/lib/public-law-shared-query";
import { CASE_LAW_LISTING_ONLY_WALK } from "@/api/lib/scheduler/tasks/case-law-listing-only-backfill";
import { isRecord } from "@/api/lib/type-guards";
import {
  testTransaction,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";
import planContracts from "@/api/tests/query-plans/contracts.json" with { type: "json" };
import { ecliOrFixtureQuery } from "@/api/tests/query-plans/ecli-fixtures";
import { oldSitemapBucketCountsQuery } from "@/api/tests/query-plans/old-sitemap-refresh-fixture";
import {
  accessPathViolations,
  explainRoot,
  heapFetchRiskViolations,
  indexedAccessPaths,
  pageIndexWalkViolations,
  scanOccurrences,
  withoutAuthorizationSubplans,
} from "@/api/tests/query-plans/plan-walker";
import type {
  AccessPath,
  ScanOccurrence,
} from "@/api/tests/query-plans/plan-walker";
import {
  PUBLIC_LAW_PLAN_DISPOSITION,
  QUERY_PLAN_REGISTRY,
} from "@/api/tests/query-plans/registry";
import type { QueryPlanMode } from "@/api/tests/query-plans/registry";
import {
  estimateHeapFetches,
  injectScaleProfile,
  SYNTHETIC_SCALE_PROFILE,
} from "@/api/tests/query-plans/scale-profile";
import type { ScaleProfile } from "@/api/tests/query-plans/scale-profile";
import {
  QUERY_PLAN_ROW_COUNT,
  QUERY_PLAN_SAMPLE,
  seedQueryPlanData,
} from "@/api/tests/query-plans/seed";

import { HIGH_VOLUME_TABLES } from "../../db/high-volume-tables";
import addressHoldIndexEntry from "../../db/online-migration-entries/indexes-corpus-address-holds-created-idx";
import { ONLINE_MIGRATION_REPAIRS } from "../../db/online-migrations";
import {
  isPendingRowRepair,
  OWN_PICK_CORPUS_WALKS,
} from "../../db/pending-row-backfill";
import { PLAN_GUARD_TABLES } from "../../db/plan-guard-tables";

const DB_TEST_TIMEOUT_MS = 120_000;
const UPDATE_PLAN_CONTRACTS =
  process.env["STELLA_UPDATE_PLAN_CONTRACTS"] === "1";
const SCALE_PROFILE =
  process.env["STELLA_QUERY_PLAN_SCALE_PROFILE"] === "physical"
    ? null
    : SYNTHETIC_SCALE_PROFILE;
const guardedTables = new Set<string>(PLAN_GUARD_TABLES);
const observedContracts: Record<
  string,
  { scans: AccessPath[]; allowSeqScan?: string }
> = {};
const scanReport: string[] = [];

const observedPaths = (scans: readonly ScanOccurrence[]): AccessPath[] =>
  scans
    .filter(({ relation }) => guardedTables.has(relation))
    .map(({ position, relation, nodeType, index }) => ({
      position,
      relation,
      nodeType,
      index,
    }));

const assertPlan = (
  violations: readonly string[],
  scans: readonly ScanOccurrence[],
) => {
  if (violations.length > 0) {
    panic(
      `${violations.join("\n")}\nObserved scans (estimated rows):\n${JSON.stringify(scans, null, 2)}`,
    );
  }
};

let client: PGlite;
let db: ReturnType<typeof drizzle>;

beforeAll(
  async () => {
    client = await createTestPglite();
    db = drizzle({ client, relations: databaseRelations });
    await seedQueryPlanData(db);
  },
  { timeout: DB_TEST_TIMEOUT_MS },
);

afterAll(async () => {
  process.stdout.write(
    `\nQuery-plan scan estimates (${SCALE_PROFILE === null ? "physical" : "synthetic"} stats; heap-fetch upper bound per loop):\n` +
      `query | position | relation | scan | index | rows | heap-fetch upper bound per loop | query matches contract\n${scanReport.join(
        "\n",
      )}\n`,
  );
  if (UPDATE_PLAN_CONTRACTS) {
    if (Object.keys(observedContracts).length !== QUERY_PLAN_REGISTRY.length) {
      panic("Plan contract update did not observe every registry entry");
    }
    writeRegeneratedFile({
      flag: "STELLA_UPDATE_PLAN_CONTRACTS",
      value: "1",
      file: new URL("contracts.json", import.meta.url),
      contents: `${JSON.stringify(observedContracts, null, 2)}\n`,
    });
  }
  await client.close();
});

type PlanRole = (typeof QUERY_PLAN_REGISTRY)[number]["role"];

const explainQuery = async (
  tx: Transaction,
  build: (tx: Transaction) => SQLWrapper,
) =>
  explainRoot(
    await tx.execute(sql`EXPLAIN (FORMAT JSON) ${build(tx).getSQL()}`),
  );

const explainPlanOn =
  (database: ReturnType<typeof drizzle>) =>
  async (
    role: PlanRole,
    build: (tx: Transaction) => SQLWrapper,
    planMode?: QueryPlanMode,
  ) => {
    const run = async (roleTx: Transaction) => {
      switch (planMode) {
        case undefined:
          break;
        case "covering-index":
          await roleTx.execute(sql`SET LOCAL enable_seqscan = off`);
          await roleTx.execute(sql`SET LOCAL enable_bitmapscan = off`);
          await roleTx.execute(sql`SET LOCAL seq_page_cost = 1000`);
          await roleTx.execute(sql`SET LOCAL random_page_cost = 1000`);
          break;
        case "registered-sources": {
          // Rolled back once planned: every other contract keeps the seed's.
          await roleTx.execute(sql`SAVEPOINT registered_sources`);
          const restored = executedRows(
            await roleTx.execute(sql`
              SELECT pg_restore_relation_stats(
                'schemaname', current_schema()::text,
                'relname', 'case_law_sources'::text,
                'reltuples', ${Object.keys(ADAPTER_KEYS).length}::real
              ) AS restored
            `),
          ).at(0);
          expect(restored).toMatchObject({ restored: true });
          const plan = await explainQuery(roleTx, build);
          await roleTx.execute(sql`ROLLBACK TO SAVEPOINT registered_sources`);
          return plan;
        }
        case "executed":
          return explainRoot(
            await roleTx.execute(
              sql`EXPLAIN (ANALYZE, FORMAT JSON) ${build(roleTx).getSQL()}`,
            ),
          );
        default:
          return planMode satisfies never;
      }
      return await explainQuery(roleTx, build);
    };

    if (role === "root") {
      return await transactionScopedDb(database)(run);
    }
    return await withPublicLawReaderRole(
      database,
      async (roleTx) => await run(testTransaction(roleTx)),
    );
  };

const explainOn =
  (database: ReturnType<typeof drizzle>) =>
  async (
    role: PlanRole,
    build: (tx: Transaction) => SQLWrapper,
    planMode?: QueryPlanMode,
  ) =>
    scanOccurrences(await explainPlanOn(database)(role, build, planMode));

const explainPhysical = async (
  role: PlanRole,
  build: (tx: Transaction) => SQLWrapper,
  planMode?: QueryPlanMode,
) => await explainOn(db)(role, build, planMode);

const explainPhysicalPlan = async (
  role: PlanRole,
  build: (tx: Transaction) => SQLWrapper,
  planMode?: QueryPlanMode,
) => await explainPlanOn(db)(role, build, planMode);

test("a contract planned for every registered source leaves the seed's own count", async () => {
  const sourceCount = async () =>
    executedRows(
      await db.execute(sql`
        SELECT reltuples FROM pg_class
        WHERE oid = 'case_law_sources'::regclass
      `),
    );
  const before = await sourceCount();
  const entry =
    QUERY_PLAN_REGISTRY.find(
      (candidate) =>
        "planMode" in candidate && candidate.planMode === "registered-sources",
    ) ?? panic("No contract plans for every registered source");
  await explainPhysical(entry.role, entry.build, "registered-sources");
  expect(before).toEqual([{ reltuples: 1 }]);
  expect(await sourceCount()).toEqual(before);
});

test("every guarded table has the physical seed before statistics injection", async () => {
  for (const table of PLAN_GUARD_TABLES) {
    const row = executedRows(
      await db.execute(sql`
        SELECT count(*)::integer AS count FROM ${sql.identifier(table)}
      `),
    ).at(0);
    // Projection writes append revision log rows of their own, and the seed
    // adds erase states past the row count.
    if (
      table === "corpus_index_projection_states" ||
      table === "corpus_index_projection_revisions"
    ) {
      expect(isRecord(row) ? row["count"] : undefined).toBeGreaterThanOrEqual(
        QUERY_PLAN_ROW_COUNT,
      );
    } else {
      expect(row).toMatchObject({ count: QUERY_PLAN_ROW_COUNT });
    }
  }
});

test("decision creation timestamps have the physical seed cardinality", async () => {
  const row = executedRows(
    await db.execute(sql`
      SELECT count(DISTINCT created_at)::integer AS count
      FROM ${caseLawDecisions}
      WHERE source_id = ${QUERY_PLAN_SAMPLE.caseLaw.sourceId}
    `),
  ).at(0);
  expect(row).toMatchObject({ count: QUERY_PLAN_ROW_COUNT });
});

test("outstanding-document fixture keeps the exact pending set selective", async () => {
  const row = executedRows(
    await db.execute(sql`
      SELECT count(*)::integer AS count
      FROM ${caseLawDecisions}
      WHERE source_id = ${QUERY_PLAN_SAMPLE.caseLaw.sourceId}
        AND ${pendingDeferredDocumentSql(caseLawDecisions)}
    `),
  ).at(0);
  expect(row).toMatchObject({ count: 8 });

  const index = executedRows(
    await db.execute(sql`
      SELECT pg_relation_size('case_law_decisions_document_open_outstanding_idx')::integer AS bytes
    `),
  ).at(0);
  const bytes =
    isRecord(index) && typeof index["bytes"] === "number"
      ? index["bytes"]
      : panic("Outstanding-document index size is not numeric");
  expect(bytes).toBeGreaterThan(0);
});

test("outstanding-document schema definitions match their online index repairs", async () => {
  for (const index of [
    DOCUMENT_OPEN_OUTSTANDING_INDEX,
    DOCUMENT_OPEN_OUTSTANDING_DATE_INDEX,
  ]) {
    const row = executedRows(
      await db.execute(sql`
      SELECT pg_get_indexdef(index_relation.oid) AS definition
      FROM pg_catalog.pg_class AS index_relation
      WHERE index_relation.relname = ${index.name}
    `),
    ).at(0);
    const definition =
      isRecord(row) && typeof row["definition"] === "string"
        ? row["definition"]
        : panic("Outstanding-document index definition is missing");
    const bodyStart = definition.indexOf(" ON ");
    if (bodyStart === -1) {
      panic("Outstanding-document index definition has no ON clause");
    }
    expect(definition.slice(bodyStart + 1)).toBe(index.definitionBody);
  }
});

test("the address hold index is declared as its online entry builds it", async () => {
  const declared = executedRows(
    await db.execute(sql`
      SELECT pg_get_indexdef(to_regclass('corpus_address_holds_created_idx')) AS definition
    `),
  );
  expect(declared).toEqual(
    addressHoldIndexEntry.values.map(({ name, definitionBody }) => ({
      definition: `CREATE INDEX ${name} ${definitionBody}`,
    })),
  );
  for (const { createSql } of addressHoldIndexEntry.values) {
    expect(createSql).toStartWith("CREATE INDEX CONCURRENTLY ");
  }
});

for (const entry of QUERY_PLAN_REGISTRY) {
  test(
    `${entry.id} checks its registered access path`,
    async () => {
      const scans = await explainPhysical(
        entry.role,
        entry.build,
        "planMode" in entry ? entry.planMode : undefined,
      );
      const guardedScans = observedPaths(scans);
      const mitigation =
        "heapFetchMitigation" in entry ? entry.heapFetchMitigation : undefined;
      if (guardedScans.length === 0 && mitigation?.type !== "snapshot") {
        panic(
          `${entry.id} has no guarded scan: ${JSON.stringify(scans, null, 2)}`,
        );
      }
      if (UPDATE_PLAN_CONTRACTS) {
        observedContracts[entry.id] = {
          scans: guardedScans,
          ...("allowSeqScan" in entry.contract
            ? { allowSeqScan: entry.contract.allowSeqScan }
            : {}),
        };
      }
      const violations = accessPathViolations(
        scans,
        UPDATE_PLAN_CONTRACTS ? guardedScans : entry.contract.scans,
        entry.class,
        "allowSeqScan" in entry.contract &&
          entry.contract.allowSeqScan.length > 0,
      );
      assertPlan(
        [
          ...violations,
          ...heapFetchRiskViolations(scans, entry.class, mitigation),
        ],
        scans,
      );
    },
    DB_TEST_TIMEOUT_MS,
  );
}

const rowsRead = async (query: SQLWrapper) =>
  executedRows(
    await transactionScopedDb(db)(
      async (tx) => await tx.execute(query.getSQL()),
    ),
  ).length;

for (const entry of QUERY_PLAN_REGISTRY) {
  if ("seededRows" in entry) {
    test(`${entry.id} reads rows the seed holds`, async () => {
      expect(await rowsRead(entry.build())).toBeGreaterThan(0);
    });
  }
}

/**
 * The pending-row walks scheduler tasks run, outside the repair registry:
 * their completion is the job's own, so they have no completion probe.
 */
const SCHEDULED_WALKS = [CASE_LAW_LISTING_ONLY_WALK.plan];
const scheduledWalks = new Set(SCHEDULED_WALKS.map(({ name }) => name));

/** Every pending-row walk: each registered backfill's, and each scheduled one. */
const PENDING_ROW_WALKS = [
  ...ONLINE_MIGRATION_REPAIRS.filter(isPendingRowRepair).map(
    ({ pendingRowWalk }) => pendingRowWalk,
  ),
  ...SCHEDULED_WALKS,
].toSorted((left, right) => compareCodeUnit(left.name, right.name));
const highVolumeTables = new Set<string>(HIGH_VOLUME_TABLES);
const HIGH_VOLUME_WALKS = PENDING_ROW_WALKS.filter(({ tableName }) =>
  highVolumeTables.has(tableName),
);

test("every pending-row walk on a high-volume table names its page index", () => {
  expect(HIGH_VOLUME_WALKS.length).toBeGreaterThan(0);
  expect(
    HIGH_VOLUME_WALKS.filter(({ pageIndex }) => pageIndex === null).map(
      ({ name }) => name,
    ),
  ).toEqual([]);
});

const ownPickWalks = new Set<string>(OWN_PICK_CORPUS_WALKS);

test("every pending-row walk on a high-volume table picks through PendingRowPick", () => {
  expect(
    HIGH_VOLUME_WALKS.filter(
      ({ name, pick }) => pick === null && !ownPickWalks.has(name),
    ).map(({ name }) => name),
  ).toEqual([]);
});

/**
 * Every read a walk owns on its table: its first page, at the walk's own
 * batch size (the most a batch reads), and the completion probe a migrate
 * run or drain runs before it.
 */
const WALK_READS = HIGH_VOLUME_WALKS.flatMap(
  ({
    name,
    tableName,
    pageIndex: declared,
    batchSize,
    probeIndex,
    firstPage,
    probe,
  }) => {
    const pageIndex = declared ?? panic(`${name} declares no page index`);
    return [
      {
        read: `${name} first page`,
        tableName,
        pageIndex,
        pageSize: batchSize,
        statement: (
          firstPage ?? panic(`${name} declares no first page`)
        ).replaceAll("$1", () => String(batchSize)),
      },
      ...(scheduledWalks.has(name)
        ? []
        : [
            {
              read: `${name} completion probe`,
              tableName,
              pageIndex: probeIndex ?? pageIndex,
              pageSize: batchSize,
              statement: probe ?? panic(`${name} declares no completion probe`),
            },
          ]),
    ];
  },
);

/** A partial index's predicate, as the catalog prints it; null for a full index. */
const partialIndexPredicate = async (index: string): Promise<string | null> => {
  const row = executedRows(
    await db.execute(sql`
      SELECT pg_get_expr(pg_index.indpred, pg_index.indrelid) AS predicate
        FROM pg_index
        JOIN pg_class ON pg_class.oid = pg_index.indexrelid
       WHERE pg_class.relname = ${index}
         AND pg_class.relnamespace = 'public'::regnamespace
    `),
  ).at(0);
  if (!isRecord(row)) {
    return panic(`No index ${index}`);
  }
  const predicate = row["predicate"];
  return typeof predicate === "string" ? predicate : null;
};

for (const { read, tableName, pageIndex, pageSize, statement } of WALK_READS) {
  test(`${read} reads through its walk's page index, never the whole key`, async () => {
    const scans = await explainPhysical("root", () => sql.raw(statement));
    assertPlan(
      pageIndexWalkViolations({
        read,
        tableName,
        pageIndex,
        partialPredicate: await partialIndexPredicate(pageIndex),
        pageSize,
        statement,
        scans,
      }),
      scans,
    );
  });
}

const PENDING_INDEX_PICKS = PENDING_ROW_WALKS.flatMap(
  ({ name, tableName, pending, pick }) =>
    pick?.kind === "pendingIndex"
      ? [{ name, tableName, pending, index: pick.pageIndex }]
      : [],
);

/**
 * A pick that walks a pending index reads only that index's rows, so the
 * index must hold exactly the repair's pending rows: its predicate is the
 * repair's own, as PostgreSQL prints both.
 */
test("every pending-index pick walks an index of exactly its pending rows", async () => {
  expect(PENDING_INDEX_PICKS.length).toBeGreaterThan(0);
  const scratch = "pending_index_pick_scratch_idx";
  for (const { name, tableName, pending, index } of PENDING_INDEX_PICKS) {
    // db-await-in-loop: one scratch index per pick, built and dropped in turn
    await db.execute(
      sql.raw(
        `CREATE INDEX ${scratch} ON public.${tableName} (id) WHERE ${pending}`,
      ),
    );
    try {
      const printed = new Map(
        executedRows(
          // db-await-in-loop: the predicates of this pick's two indexes
          await db.execute(sql`
            SELECT built.relname AS name,
                   pg_get_expr(pg_index.indpred, pg_index.indrelid) AS predicate
              FROM pg_index
              JOIN pg_class AS built ON built.oid = pg_index.indexrelid
             WHERE built.relname IN (${index}, ${scratch})`),
        ).flatMap((row) =>
          isRecord(row) && typeof row["name"] === "string"
            ? [[row["name"], row["predicate"]] as const]
            : [],
        ),
      );
      expect(printed.get(scratch), name).toBeString();
      expect(printed.get(index), name).toBe(printed.get(scratch));
    } finally {
      // db-await-in-loop: the scratch index goes before the next pick's
      await db.execute(sql.raw(`DROP INDEX ${scratch}`));
    }
  }
});

test("outstanding-document probe is an index-only LIMIT 1 lookup", async () => {
  const entry =
    QUERY_PLAN_REGISTRY.find(
      ({ id }) => id === "case-law.outstanding-document-probe",
    ) ?? panic("Outstanding-document probe is absent from the plan registry");
  const plan = await explainPhysicalPlan(
    entry.role,
    entry.build,
    "planMode" in entry ? entry.planMode : undefined,
  );
  const scans = scanOccurrences(plan);
  const paths = indexedAccessPaths(plan, "case_law_decisions", {
    accessKind: "index-only",
  });
  expect(scans.some(({ nodeType }) => nodeType === "Seq Scan")).toBe(false);
  expect(scans).toHaveLength(1);
  expect(paths).toHaveLength(1);
  expect(paths[0]?.branches.map(({ indexName }) => indexName)).toEqual([
    "case_law_decisions_document_open_outstanding_idx",
  ]);
  expect(scans[0]).toMatchObject({
    relation: "case_law_decisions",
    index: "case_law_decisions_document_open_outstanding_idx",
    limitAbove: true,
  });
  expect(scans[0]?.limitRows).toBeLessThanOrEqual(1);
});

/**
 * A work-anchored citation read scans the citation table two ways: its anchor
 * ranges, keyed by a version id the statement binds, and the canonical rule's
 * rival probes, keyed by a citing version the row names.
 */
const citationScansOf = (scans: readonly ScanOccurrence[]) => {
  const citations = scans.filter(
    ({ relation }) => relation === "case_law_citations",
  );
  const isAnchor = ({ indexCond }: ScanOccurrence) =>
    indexCond?.includes("'::uuid") ?? false;
  return {
    anchors: citations.filter(isAnchor),
    probes: citations.filter((scan) => !isAnchor(scan)),
  };
};

/** Rivals are found through a citing version's own rows, never the cited side. */
const expectCitingSideProbes = (probes: readonly ScanOccurrence[]) => {
  for (const probe of probes) {
    expect(probe.index).toBe("case_law_citations_citing_page_idx");
    expect(probe.indexCond ?? "").toContain("citing_decision_id");
  }
};

test("each retired-history window starts at its keyset inside the index and stops at its limit", async () => {
  // The bound as the plan prints it: a filter would read every row the
  // earlier pages deleted, as an unbounded page did.
  const bounds = {
    "corpus-index.retired-states-window": /\(entity_id > '/u,
    "corpus-index.retired-intents-window":
      /ROW\(entity_id, created_at\) >= ROW\(/u,
    "corpus-index.retired-delete-tasks-window":
      /ROW\(index_id, delete_opstamp\) > ROW\(/u,
    "corpus-index.retired-revision-log-window": /\(revision > '/u,
  } as const;
  for (const [id, bound] of Object.entries(bounds)) {
    const entry = QUERY_PLAN_REGISTRY.find((candidate) => candidate.id === id);
    if (entry === undefined) {
      panic(`${id} has no query-plan entry`);
    }
    const scans = await explainPhysical(
      entry.role,
      entry.build,
      "planMode" in entry ? entry.planMode : undefined,
    );
    expect(scans).toHaveLength(1);
    const [scan] = scans;
    expect(scan?.indexCond ?? "").toMatch(bound);
    expect(scan?.filter ?? null).toBeNull();
    expect(scan?.limitAbove).toBe(true);
  }
});

test("citation summary caps both indexed citation scans before joining decisions", async () => {
  const entry = QUERY_PLAN_REGISTRY.find(
    (candidate) => candidate.id === "case-law.citation-summary",
  );
  if (entry === undefined) {
    panic("Citation summary has no query-plan entry");
  }
  const scans = await explainPhysical(entry.role, entry.build, entry.planMode);
  const { anchors: citations, probes } = citationScansOf(scans);
  expectCitingSideProbes(probes);
  expect(citations).toHaveLength(2);
  expect(
    citations.map(({ index }) => index ?? "").toSorted(compareCodeUnit),
  ).toEqual([
    "case_law_citations_cited_page_idx",
    "case_law_citations_citing_page_idx",
  ]);
  for (const { limitAbove, limitRows } of citations) {
    expect(limitAbove).toBe(true);
    expect(limitRows).toBeLessThanOrEqual(CITATION_SUMMARY_SCAN_LIMIT + 1);
  }
});

test("top citing decisions cap the indexed citation scan before joining decisions", async () => {
  const entry = QUERY_PLAN_REGISTRY.find(
    (candidate) => candidate.id === "case-law.top-citing-decisions",
  );
  if (entry === undefined) {
    panic("Top citing decisions have no query-plan entry");
  }
  const scans = await explainPhysical(entry.role, entry.build, entry.planMode);
  const { anchors: citations, probes } = citationScansOf(scans);
  expectCitingSideProbes(probes);
  expect(citations).toHaveLength(1);
  expect(citations.map(({ index }) => index)).toEqual([
    "case_law_citations_cited_page_idx",
  ]);
  for (const { limitAbove, limitRows } of citations) {
    expect(limitAbove).toBe(true);
    // The summary's own candidates: its cap plus the one row that marks it.
    expect(limitRows).toBeLessThanOrEqual(CITATION_SUMMARY_SCAN_LIMIT + 1);
  }
});

test(
  "the old ECLI OR shape fails while the UNION shape keeps both indexes",
  async () => {
    const oldScans = await explainPhysical(
      "public-law-reader",
      ecliOrFixtureQuery,
    );
    const oldViolations = accessPathViolations(oldScans, [], "point", false);
    expect(
      oldViolations.some((violation) =>
        violation.includes("OR with a subplan"),
      ),
    ).toBe(true);

    const union =
      QUERY_PLAN_REGISTRY.find(
        (entry) => entry.id === "case-law.ecli-identity",
      ) ?? panic("ECLI query is absent from the plan registry");
    const unionScans = await explainPhysical(union.role, union.build);
    expect(unionScans.some(({ nodeType }) => nodeType === "Seq Scan")).toBe(
      false,
    );
    const indexes = unionScans.map(({ index }) => index);
    expect(indexes).toContain("case_law_decisions_ecli_upper_idx");
    // Identifier values are compared by their match key, which the identifier
    // rows' match-key index serves.
    expect(indexes).toContain("case_law_decision_identifiers_match_key_idx");
    assertPlan(
      accessPathViolations(
        unionScans,
        UPDATE_PLAN_CONTRACTS
          ? observedPaths(unionScans)
          : union.contract.scans,
        union.class,
        false,
      ),
      unionScans,
    );
  },
  DB_TEST_TIMEOUT_MS,
);

test(
  "the old unbounded sitemap refresh exposes heap-fetch risk",
  async () => {
    const oldPlan = await explainPhysicalPlan(
      "root",
      oldSitemapBucketCountsQuery,
      "covering-index",
    );
    const oldScans = scanOccurrences(oldPlan);
    const coveringPaths = indexedAccessPaths(oldPlan, "case_law_decisions", {
      accessKind: "index-only",
    });
    const decisionScans = oldScans.filter(
      ({ relation }) => relation === "case_law_decisions",
    );
    expect(coveringPaths.length).toBeGreaterThan(0);
    expect(coveringPaths).toHaveLength(decisionScans.length);
    expect(decisionScans.some(({ limitAbove }) => !limitAbove)).toBe(true);
    expect(heapFetchRiskViolations(oldScans, "aggregate")).toContain(
      "root/0/0/0: heap-fetch risk on case_law_decisions: declare one mitigation",
    );
  },
  DB_TEST_TIMEOUT_MS,
);

test(
  "the sitemap month count reads one country-month range of the sitemap index",
  async () => {
    const entry =
      QUERY_PLAN_REGISTRY.find(
        ({ id }) => id === "case-law.sitemap-month-count",
      ) ?? panic("Sitemap month count is absent from the plan registry");
    const scans = await explainPhysical(
      entry.role,
      entry.build,
      "planMode" in entry ? entry.planMode : undefined,
    );
    const decisions = scans.filter(
      ({ relation }) => relation === "case_law_decisions",
    );
    expect(decisions).toHaveLength(3);
    expect(decisions[0]?.nodeType).not.toBe("Seq Scan");
    expect(decisions[0]?.index).toBe(
      "case_law_decisions_sitemap_month_published_idx",
    );
    // The country and both ends of the month bound the range the scan reads.
    expect(decisions[0]?.indexCond).toMatch(/\bcountry(?:\)::text)? = /u);
    expect(decisions[0]?.indexCond).toMatch(/\bdecision_date >= /u);
    expect(decisions[0]?.indexCond).toMatch(/\bdecision_date < /u);
    expect(
      heapFetchRiskViolations(
        scans,
        entry.class,
        "heapFetchMitigation" in entry ? entry.heapFetchMitigation : undefined,
      ),
    ).toEqual([]);
  },
  DB_TEST_TIMEOUT_MS,
);

test.each(["case-law.sitemap-month-count", "case-law.sitemap-shard-read"])(
  "%s confines its language-group probes to the document group",
  async (id) => {
    const entry =
      QUERY_PLAN_REGISTRY.find((candidate) => candidate.id === id) ??
      panic(`Sitemap query is absent from the plan registry: ${id}`);
    const scans = await explainPhysical(
      entry.role,
      entry.build,
      "planMode" in entry ? entry.planMode : undefined,
    );
    const decisions = scans.filter(
      ({ relation }) => relation === "case_law_decisions",
    );
    const shardRead = id === "case-law.sitemap-shard-read";
    // The count cuts and counts the month off its index, and probes each
    // decision's representative; the shard read reads one range of the date
    // index and probes the representative and the alternates of each row.
    expect(decisions).toHaveLength(shardRead ? 3 : 3);
    const outer = decisions.find(({ index }) =>
      shardRead
        ? index === "case_law_decisions_country_date_published_idx"
        : index === "case_law_decisions_sitemap_month_published_idx",
    );
    expect(outer?.indexCond).toMatch(/\bcountry(?:\)::text)? = /u);
    if (shardRead) {
      // The month's ends and the range's start bound the index range.
      expect(outer?.indexCond).toMatch(
        /COALESCE\(decision_date, '-infinity'::date\) >= /u,
      );
      expect(outer?.indexCond).toMatch(
        /COALESCE\(decision_date, '-infinity'::date\) < /u,
      );
      expect(outer?.indexCond).toMatch(
        /ROW\(COALESCE\(decision_date, '-infinity'::date\), id\) >= /u,
      );
    } else {
      expect(outer?.indexCond).toMatch(/\bdecision_date >= /u);
      expect(outer?.indexCond).toMatch(/\bdecision_date < /u);
    }
    const representative = decisions.find(({ indexCond }) =>
      indexCond?.includes("id < case_law_decisions"),
    );
    const alternate = decisions.find(({ filter }) =>
      filter?.includes("language)::text <> (case_law_decisions.language"),
    );
    expect(representative).toBeDefined();
    expect(alternate === undefined).toBe(!shardRead);
    for (const probe of shardRead
      ? [representative, alternate]
      : [representative]) {
      expect(probe?.index).toBe(
        "case_law_decisions_language_group_published_idx",
      );
      expect(probe?.indexCond).toMatch(
        /language_group_key(?:\)::text)? = \(case_law_decisions\w*\.language_group_key/u,
      );
      expect(probe?.indexCond).toMatch(
        /country(?:\)::text)? = \(case_law_decisions\w*\.country/u,
      );
    }
    for (const alias of shardRead
      ? ["sitemap_sibling_source", "sitemap_alternate_source"]
      : ["sitemap_sibling_source"]) {
      const source = scans.find((scan) => scan.alias === alias);
      expect(source?.relation).toBe("case_law_sources");
      expect(source?.filter).toContain("allowsRedistribution");
    }
  },
);

for (const id of [
  "case-law.citation-key-reopen-contest",
  "case-law.citation-host-reopen-page",
  "case-law.citation-key-reopen-revive",
] as const) {
  test(`${id} starts at its cursor and stops at its limit`, async () => {
    const entry =
      QUERY_PLAN_REGISTRY.find((candidate) => candidate.id === id) ??
      panic(`${id} has no query-plan entry`);
    const scan = (await explainPhysical(entry.role, entry.build)).find(
      ({ relation }) => relation === "case_law_citations",
    );
    // The cursor is an index condition and nothing is filtered: a filter
    // would read past the page for rows it rejects.
    expect(scan?.indexCond ?? "").toMatch(/ROW\(.+, id\) > ROW\(/u);
    expect(scan?.filter ?? null).toBeNull();
    expect(scan?.limitAbove).toBe(true);
  });
}

test("a change-log prune page starts at its position inside the key and stops at its limit", async () => {
  const entry = QUERY_PLAN_REGISTRY.find(
    (candidate) => candidate.id === "corpus-change-log.prune-window",
  );
  if (entry === undefined) {
    panic("corpus-change-log.prune-window has no query-plan entry");
  }
  const scans = await explainPhysical(entry.role, entry.build);
  expect(scans).toHaveLength(1);
  const [scan] = scans;
  // Both bounds as index conditions: as a filter, the page would read every
  // entry earlier pages deleted.
  expect(scan?.index).toBe("corpus_change_log_pkey");
  expect(scan?.indexCond ?? "").toMatch(/\(xid >= '1200'::xid8\)/u);
  expect(scan?.indexCond ?? "").toMatch(/\(xid < '1800'::xid8\)/u);
  expect(scan?.filter ?? null).toBeNull();
  expect(scan?.limitAbove).toBe(true);
});

test("every shared public-law query has a registered or reasoned disposition", () => {
  expect(Object.keys(planContracts).toSorted()).toEqual(
    QUERY_PLAN_REGISTRY.map(({ id }) => id).toSorted(),
  );
  const ids = Object.values(PUBLIC_LAW_SHARED_QUERY).toSorted();
  expect(Object.keys(PUBLIC_LAW_PLAN_DISPOSITION).toSorted()).toEqual(ids);
  for (const disposition of Object.values(PUBLIC_LAW_PLAN_DISPOSITION)) {
    switch (disposition.type) {
      case "registered":
        expect(
          QUERY_PLAN_REGISTRY.some(({ id }) => id === disposition.id),
        ).toBe(true);
        break;
      case "excluded":
        expect(disposition.reason.length).toBeGreaterThan(0);
        break;
    }
  }
});

test("recognizes the workspace RLS subplan in its real role", async () => {
  const plan = await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL ROLE stella`);
    await tx.execute(sql`SELECT set_config('app.workspace_ids', '{}', true)`);
    await tx.execute(
      sql`SELECT set_config('app.workspace_access_mode', 'membership', true)`,
    );
    const result = await tx.execute(
      sql`EXPLAIN (FORMAT JSON) SELECT id FROM entities WHERE workspace_id = '00000000-0000-7000-8000-000000000001'::uuid`,
    );
    return explainRoot(result);
  });
  const scan =
    scanOccurrences(plan).at(0) ?? panic("Workspace RLS plan has no scan");
  expect(scan.relation).toBe("entities");
  expect(scan.filter).toContain("SubPlan");
  expect(scan.subplans.some(({ relations }) => relations.includes("aw"))).toBe(
    true,
  );
  expect(withoutAuthorizationSubplans(scan)).not.toContain("SubPlan");
  if (UPDATE_PLAN_CONTRACTS) {
    writeRegeneratedFile({
      flag: "STELLA_UPDATE_PLAN_CONTRACTS",
      value: "1",
      file: new URL("workspace-rls-plan.fixture.json", import.meta.url),
      contents: `${JSON.stringify(plan, null, 2)}\n`,
    });
  }
});

const reportRegistryScans = async (profile: ScaleProfile | null) => {
  const reportClient = await createTestPglite();
  try {
    const reportDb = drizzle({
      client: reportClient,
      relations: databaseRelations,
    });
    await seedQueryPlanData(reportDb);
    if (profile !== null) {
      await injectScaleProfile(reportDb, profile);
    }
    for (const entry of QUERY_PLAN_REGISTRY) {
      const scans = await explainOn(reportDb)(
        entry.role,
        entry.build,
        "planMode" in entry ? entry.planMode : undefined,
      );
      const matchesContract =
        accessPathViolations(
          scans,
          entry.contract.scans,
          entry.class,
          "allowSeqScan" in entry.contract &&
            entry.contract.allowSeqScan.length > 0,
        ).length === 0;
      for (const scan of scans) {
        if (!guardedTables.has(scan.relation)) {
          continue;
        }
        scanReport.push(
          [
            entry.id,
            scan.position,
            scan.relation,
            scan.nodeType,
            scan.index ?? "none",
            scan.rows ?? "unknown",
            profile === null
              ? "n/a"
              : (estimateHeapFetches(scan, profile) ?? "n/a"),
            matchesContract ? "yes" : "no",
          ].join(" | "),
        );
      }
    }
  } finally {
    await reportClient.close();
  }
};

test(
  "reports registry scan estimates",
  async () => {
    await reportRegistryScans(SCALE_PROFILE);
    expect(scanReport.length).toBeGreaterThanOrEqual(
      QUERY_PLAN_REGISTRY.length,
    );
  },
  DB_TEST_TIMEOUT_MS,
);
