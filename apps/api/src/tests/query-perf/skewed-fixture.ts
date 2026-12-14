import { panic } from "better-result";
import { type SQL, sql } from "drizzle-orm";
import * as v from "valibot";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";

import { corpusIndexGenerations } from "@/api/db/schema";
import type { TransactionOf } from "@/api/db/scoped";
import { type SafeId, toSafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import type { GatedTestDb } from "@/api/tests/gated-test-database";

import { withoutTriggers } from "./corpus-seed";

/**
 * A skewed population for two parent/child pairs that bounded reads walk:
 * case-law sources and their decisions, and corpus projection entities and
 * their revisions (one state per entity, many intents). Production sets are
 * not uniform: one parent holds a very large set, a few hold hundreds, most
 * hold a handful, and some hold none. A read bounded by its page reads the same rows
 * however large the parent it pages through; a read bounded only by the
 * parent's size reads it all. The large parent tells the two apart.
 *
 * Children per parent at scale k (the same for both pairs; every set grows
 * with k, the parents stay as many):
 * - one large parent: 5,000 k children;
 * - 20 medium parents: 50 k children each;
 * - 200 small parents: 5 k children each;
 * - one empty parent: none.
 * 7,000 children per pair at 1x and 28,000 at 4x, so both builds, a copy
 * per measured read and every measurement stay well under a minute on a CI
 * runner.
 *
 * About 30 % of the stored tuples are dead: 3 children in 14 are updated
 * twice after a VACUUM, with autovacuum off, through an indexed column, so
 * an index walk reads the dead entries too. The planner sees the production
 * shape (`PRODUCTION_SHAPE`), restored with `pg_restore_relation_stats` and
 * `pg_restore_attribute_stats`, so it picks the plans production picks while
 * the work meter counts the rows the fixture really holds. The shape is the
 * same at every scale, so both scales get the same row estimates (an index's
 * cost still reads its real pages, so a plan may pick another index).
 */
const SKEW_SHAPE = {
  largeChildren: 5000,
  mediumParents: 20,
  mediumChildren: 50,
  smallParents: 200,
  smallChildren: 5,
} as const;

export const SKEW_SCALES = [1, 4] as const;
export type SkewScale = (typeof SKEW_SCALES)[number];

/** Rows production holds per table, and how its parents share them. */
const PRODUCTION_ROWS = 10_000_000;
const PRODUCTION_LARGE_PARENT_ROWS = 100_000;
const PRODUCTION_MEDIUM_PARENT_ROWS = 313;

type ParentKeyStats = {
  column: string;
  /** Distinct parents, or a negative fraction of rows as `n_distinct` takes it. */
  distinct: number;
  /** Whether the large and medium parents are the column's common values. */
  skewed: boolean;
};

const PRODUCTION_SHAPE = {
  case_law_decisions: {
    rows: PRODUCTION_ROWS,
    parentKey: { column: "source_id", distinct: 60, skewed: true },
  },
  corpus_index_projection_intents: {
    rows: PRODUCTION_ROWS,
    // p99 of 50 revisions per entity.
    parentKey: { column: "entity_id", distinct: 200_000, skewed: true },
  },
  corpus_index_projection_states: {
    rows: PRODUCTION_ROWS,
    parentKey: { column: "entity_id", distinct: -1, skewed: false },
  },
} as const satisfies Record<
  string,
  { rows: number; parentKey: ParentKeyStats }
>;

type FixtureTable = keyof typeof PRODUCTION_SHAPE;
const FIXTURE_TABLES = Object.keys(PRODUCTION_SHAPE).filter(
  (table): table is FixtureTable => Object.hasOwn(PRODUCTION_SHAPE, table),
);

/** The projection generation whose history the fixture holds, retired. */
const GENERATION = "case_law_v9";
const MANIFEST = CORPUS_INDEX_MANIFESTS[GENERATION];
const INDEX_ID = `${GENERATION}_cs_sk`;
const FIXTURE_TIME = "TIMESTAMPTZ '2026-01-01 00:00:00+00'";
const EMPTY_PARENT = 0xff_ff_ff;
/** Rows per seed statement, inside the fixture connection's statement timeout. */
const CHUNK_ROWS = 5000;

type SeedHandle = Pick<TransactionOf<GatedTestDb>, "execute">;

type Parents = { first: number; last: number; children: number };
type ParentGroups = Record<"large" | "medium" | "small", Parents>;

const parentsAt = (scale: SkewScale): ParentGroups => ({
  large: { first: 0, last: 0, children: SKEW_SHAPE.largeChildren * scale },
  medium: {
    first: 1,
    last: SKEW_SHAPE.mediumParents,
    children: SKEW_SHAPE.mediumChildren * scale,
  },
  small: {
    first: SKEW_SHAPE.mediumParents + 1,
    last: SKEW_SHAPE.mediumParents + SKEW_SHAPE.smallParents,
    children: SKEW_SHAPE.smallChildren * scale,
  },
});

/** A UUID in the fixture's own range, ordered by `parent`. */
const parentUuid = (group: "5e00" | "5e01", parent: string) =>
  `('01990000-${group}-7000-8000-' || lpad(to_hex(${parent}), 12, '0'))::uuid`;
const sourceIdOf = (parent: number) =>
  toSafeId<"caseLawSource">(
    `01990000-5e00-7000-8000-${parent.toString(16).padStart(12, "0")}`,
  );
const entityIdOf = (parent: number) =>
  toSafeId<"caseLawDecision">(
    `01990000-5e01-7000-8000-${parent.toString(16).padStart(12, "0")}`,
  );

/**
 * Each parent's children `n` in `first..last` of `children`, one statement
 * per chunk of the largest parent; smaller parents go in one statement.
 */
const childRanges = ({ first, last, children }: Parents) =>
  first === last
    ? Array.from({ length: Math.ceil(children / CHUNK_ROWS) }, (_, index) => ({
        parents: { first, last },
        from: index * CHUNK_ROWS + 1,
        to: Math.min((index + 1) * CHUNK_ROWS, children),
      }))
    : [{ parents: { first, last }, from: 1, to: children }];

const seedSources = async (database: SeedHandle, { small }: ParentGroups) => {
  await database.execute(
    sql.raw(`INSERT INTO case_law_sources (id, adapter_key, name, enabled)
      SELECT ${parentUuid("5e00", "p")},
        CASE WHEN p = 0 THEN '${ADAPTER_KEYS.CZ_UOHS}' ELSE 'query-perf-skew-' || p END,
        'Skewed fixture ' || p, false
      FROM (SELECT generate_series(0, ${String(small.last)}) AS p
        UNION ALL SELECT ${String(EMPTY_PARENT)}) parents`),
  );
};

/**
 * Decisions with everything a replay reads: a stored payload key and text
 * shown. `created_at` grows with `n`, so a parent's walk order is `n`. The
 * docket columns builder keys each synthetic reference to its own lowercase
 * text as the citation and, being no docket of any grammar, to no case file.
 */
const seedDecisions = async (database: SeedHandle, parents: Parents) => {
  for (const { parents: range, from, to } of childRanges(parents)) {
    // db-await-in-loop: bounded seed chunks keep each statement inside the fixture's statement timeout.
    await database.execute(
      sql.raw(`INSERT INTO case_law_decisions
        (id, source_id, source_document_id, case_number, citation_key,
         docket_family_key, country, court, language,
         source_raw_s3_key, metadata, created_at, updated_at)
        SELECT overlay(overlay(md5('skew-decision-' || p || '-' || n) placing '4' from 13) placing '8' from 17)::uuid, ${parentUuid("5e00", "p")},
          'skew-' || n, 'skew-' || p || '-' || n, 'skew-' || p || '-' || n, NULL, 'CZE', 'Fixture court', 'cs',
          'case-law/raw/skew/' || p || '/' || n, '{}'::jsonb,
          ${FIXTURE_TIME} + n * interval '1 second',
          ${FIXTURE_TIME} + n * interval '1 second'
        FROM generate_series(${String(range.first)}, ${String(range.last)}) p,
          generate_series(${String(from)}, ${String(to)}) n`),
    );
  }
};

const fingerprintOf = (parent: string, epoch: string) =>
  `md5('skew-fp-' || ${parent} || '-' || ${epoch}) || md5('skew-fp2-' || ${parent} || '-' || ${epoch})`;
const intentIdOf = (parent: string, epoch: string) =>
  `overlay(overlay(md5('skew-intent-' || ${parent} || '-' || ${epoch}) placing '4' from 13) placing '8' from 17)::uuid`;

/**
 * An entity's revision history: every earlier revision settled (deleted from
 * the index and proven so), the last one applied and named by the state.
 */
const seedProjection = async (database: SeedHandle, parents: Parents) => {
  const children = String(parents.children);
  for (const { parents: range, from, to } of childRanges(parents)) {
    // db-await-in-loop: bounded seed chunks keep each statement inside the fixture's statement timeout.
    await database.execute(
      sql.raw(`INSERT INTO corpus_index_projection_intents
        (id, family, generation, entity_id, epoch, fingerprint, index_id, status,
         expected_document_count, append_started_at, append_committed_at,
         append_publish_barrier_at, applied_at, cleanup_not_before,
         cleanup_started_at, delete_opstamp, delete_task_created_at, settled_at,
         created_at, updated_at)
        SELECT ${intentIdOf("p", "e")}, 'case_law', '${GENERATION}',
          ${parentUuid("5e01", "p")}, e, ${fingerprintOf("p", "e")}, '${INDEX_ID}',
          CASE WHEN e = ${children} THEN 'applied' ELSE 'settled' END, 3,
          at, at, CASE WHEN e = ${children} THEN NULL ELSE at END,
          CASE WHEN e = ${children} THEN at END,
          CASE WHEN e = ${children} THEN NULL ELSE at END,
          CASE WHEN e = ${children} THEN NULL ELSE at END,
          CASE WHEN e = ${children} THEN NULL ELSE e END,
          CASE WHEN e = ${children} THEN NULL ELSE at END,
          CASE WHEN e = ${children} THEN NULL ELSE at END,
          at, at
        FROM generate_series(${String(range.first)}, ${String(range.last)}) p,
          generate_series(${String(from)}, ${String(to)}) e,
          LATERAL (SELECT ${FIXTURE_TIME} + e * interval '1 second' AS at) stamp`),
    );
  }
  await database.execute(
    sql.raw(`INSERT INTO corpus_index_projection_states
      (family, generation, entity_id, desired_action, desired_epoch,
       desired_fingerprint, desired_index_id, work_status, applied_action,
       applied_epoch, applied_revision, applied_fingerprint, applied_index_id,
       applied_at, created_at, updated_at)
      SELECT 'case_law', '${GENERATION}', ${parentUuid("5e01", "p")}, 'upsert',
        ${children}, ${fingerprintOf("p", children)}, '${INDEX_ID}', 'eligible',
        'upsert', ${children}, ${intentIdOf("p", children)},
        ${fingerprintOf("p", children)}, '${INDEX_ID}', ${FIXTURE_TIME},
        ${FIXTURE_TIME}, ${FIXTURE_TIME}
      FROM generate_series(${String(parents.first)}, ${String(parents.last)}) p`),
  );
};

/** An entity the generation wants and never projected: a state, no revision. */
const seedEmptyEntity = async (database: SeedHandle) => {
  await database.execute(
    sql.raw(`INSERT INTO corpus_index_projection_states
      (family, generation, entity_id, desired_action, desired_epoch,
       desired_fingerprint, desired_index_id, work_status, created_at, updated_at)
      VALUES ('case_law', '${GENERATION}', ${parentUuid("5e01", String(EMPTY_PARENT))},
        'upsert', 1, ${fingerprintOf(String(EMPTY_PARENT), "1")}, '${INDEX_ID}',
        'eligible', ${FIXTURE_TIME}, ${FIXTURE_TIME})`),
  );
};

/** 3 rows in 14, by a key the seed numbered, updated twice. */
const DEAD_TUPLE_UPDATES = [
  {
    table: "case_law_decisions",
    write: `UPDATE case_law_decisions SET updated_at = updated_at + interval '1 second'
      WHERE source_id >= '01990000-5e00-7000-8000-000000000000'::uuid
        AND source_id <= '01990000-5e00-7000-8000-ffffffffffff'::uuid
        AND split_part(case_number, '-', 3)::integer % 14 < 3`,
  },
  {
    table: "corpus_index_projection_intents",
    write: `UPDATE corpus_index_projection_intents SET updated_at = updated_at + interval '1 second'
      WHERE family = 'case_law' AND generation = '${GENERATION}' AND epoch % 14 < 3`,
  },
  {
    table: "corpus_index_projection_states",
    write: `UPDATE corpus_index_projection_states SET updated_at = updated_at + interval '1 second'
      WHERE family = 'case_law' AND generation = '${GENERATION}'
        AND ('x' || right(entity_id::text, 8))::bit(32)::integer % 14 < 3`,
  },
] as const;

const RelationSize = v.object({
  relation: v.string(),
  pages: v.number(),
  tuples: v.number(),
  allVisible: v.number(),
});

/** The table and each of its indexes, as VACUUM left them. */
const relationSizes = async (database: GatedTestDb, table: FixtureTable) =>
  v.parse(
    v.array(RelationSize),
    executedRows(
      await database.execute(sql`SELECT relation.relname AS relation,
          (pg_relation_size(relation.oid) / current_setting('block_size')::integer)::float8 AS pages,
          greatest(relation.reltuples, 0)::float8 AS tuples,
          relation.relallvisible::float8 AS "allVisible"
        FROM pg_class relation
        WHERE relation.oid = ${`public.${table}`}::regclass
          OR relation.oid IN (SELECT indexrelid FROM pg_index
            WHERE indrelid = ${`public.${table}`}::regclass)
        ORDER BY relation.oid = ${`public.${table}`}::regclass DESC, relation.relname`),
    ),
  );

const sqlArray = (values: readonly string[]) => `{${values.join(",")}}`;

/**
 * A statistics restore refuses an argument with a warning and `false`, not
 * an error, so its answer is checked.
 */
const restored = async (database: GatedTestDb, what: string, call: SQL) => {
  const [row] = v.parse(
    v.tuple([v.object({ restored: v.boolean() })]),
    executedRows(await database.execute(call)),
  );
  if (!row.restored) {
    panic(`PostgreSQL refused the ${what}`);
  }
};

/**
 * The planner estimates a table's rows as its stored density times its
 * current pages, so the stored pages are the real ones and the stored rows
 * the production count: the estimate is the production count at any scale.
 * An index's rows (which the planner reads for a partial index) scale by the
 * same factor.
 */
const restoreProductionStats = async (
  database: GatedTestDb,
  table: FixtureTable,
  { large, medium }: { large: string; medium: readonly string[] },
) => {
  const { rows, parentKey } = PRODUCTION_SHAPE[table];
  const [first, ...indexes] = await relationSizes(database, table);
  const heap =
    first !== undefined && first.tuples > 0
      ? first
      : panic(`The skewed fixture left ${table} without rows`);
  const factor = rows / heap.tuples;
  for (const relation of [heap, ...indexes]) {
    // db-await-in-loop: one statistics restore per relation of a fixed table.
    await restored(
      database,
      `relation statistics of ${relation.relation}`,
      sql`SELECT pg_catalog.pg_restore_relation_stats(
        'schemaname', 'public', 'relname', ${relation.relation}::text,
        'relpages', ${relation.pages}::integer,
        'reltuples', ${relation === heap ? rows : relation.tuples * factor}::real,
        'relallvisible', ${relation.allVisible}::integer) AS restored`,
    );
  }
  const parentStats: ParentKeyStats = parentKey;
  const common = parentStats.skewed
    ? sql`, 'most_common_vals', ${sqlArray([large, ...medium])}::text,
        'most_common_freqs', ${sqlArray([
          String(PRODUCTION_LARGE_PARENT_ROWS / rows),
          ...medium.map(() => String(PRODUCTION_MEDIUM_PARENT_ROWS / rows)),
        ])}::real[]`
    : sql``;
  await restored(
    database,
    `${table}.${parentStats.column} statistics`,
    sql`SELECT pg_catalog.pg_restore_attribute_stats(
      'schemaname', 'public', 'relname', ${table}::text,
      'attname', ${parentStats.column}::text, 'inherited', false,
      'null_frac', 0::real, 'avg_width', 16::integer,
      'n_distinct', ${parentStats.distinct}::real${common}) AS restored`,
  );
};

const Explained = v.tuple([
  v.object({
    "QUERY PLAN": v.tuple([
      v.object({ Plan: v.object({ "Plan Rows": v.number() }) }),
    ]),
  }),
]);

/** The rows the planner expects of `query`, which is planned and not run. */
const plannedRows = async (database: GatedTestDb, query: SQL) =>
  v.parse(
    Explained,
    executedRows(await database.execute(sql`EXPLAIN (FORMAT JSON) ${query}`)),
  )[0]["QUERY PLAN"][0].Plan["Plan Rows"];

/**
 * The planner sees production: every fixture table holds its production
 * rows, and the large parent its production share. Only planned, so no row
 * is read and no index entry marked before the measured reads.
 */
const assertProductionEstimates = async (database: GatedTestDb) => {
  const expected = [
    ...FIXTURE_TABLES.map((table) => ({
      what: table,
      query: sql`SELECT 1 FROM ${sql.identifier(table)}`,
      rows: PRODUCTION_SHAPE[table].rows,
    })),
    {
      what: "the large source's decisions",
      query: sql`SELECT 1 FROM case_law_decisions WHERE source_id = ${sourceIdOf(0)}`,
      rows: PRODUCTION_LARGE_PARENT_ROWS,
    },
    {
      what: "the large entity's revisions",
      query: sql`SELECT 1 FROM corpus_index_projection_intents WHERE entity_id = ${entityIdOf(0)}`,
      rows: PRODUCTION_LARGE_PARENT_ROWS,
    },
  ];
  for (const { what, query, rows } of expected) {
    // db-await-in-loop: one plan per fixture table and large parent.
    const planned = await plannedRows(database, query);
    if (planned !== rows) {
      panic(
        `The planner expects ${String(planned)} rows of ${what}, not the restored ${String(rows)}`,
      );
    }
  }
};

/**
 * The fixture holds what the shape says of the large parents, counted before
 * the VACUUM, while no tuple is dead and no index entry can be marked.
 */
const assertLargeParents = async (database: GatedTestDb, children: number) => {
  const [held] = v.parse(
    v.tuple([v.object({ decisions: v.number(), revisions: v.number() })]),
    executedRows(
      await database.execute(sql`SELECT
        (SELECT count(*)::integer FROM case_law_decisions WHERE source_id = ${sourceIdOf(0)}) AS decisions,
        (SELECT count(*)::integer FROM corpus_index_projection_intents
          WHERE family = 'case_law' AND generation = ${GENERATION}
            AND entity_id = ${entityIdOf(0)}) AS revisions`),
    ),
  );
  if (held.decisions !== children || held.revisions !== children) {
    panic(
      `The large parents hold ${String(held.decisions)} decisions and ${String(held.revisions)} revisions, not ${String(children)}`,
    );
  }
};

export type SkewedFixture = {
  scale: SkewScale;
  generation: { family: "case_law"; generation: typeof GENERATION };
  sources: {
    large: SafeId<"caseLawSource">;
    empty: SafeId<"caseLawSource">;
  };
  entities: {
    large: SafeId<"caseLawDecision">;
    empty: SafeId<"caseLawDecision">;
  };
  /** The large source's decisions in walk order: first, last, and `tail` before the last. */
  largeWalk: {
    first: SafeId<"caseLawDecision">;
    last: SafeId<"caseLawDecision">;
    /** The row a page starts after to reach the last `TAIL_ROWS` rows. */
    tailAfter: SafeId<"caseLawDecision">;
  };
  children: { large: number };
};

/** Rows left after the tail page's start: fewer than any page holds. */
export const TAIL_ROWS = 40;

const DecisionId = v.object({ id: v.string() });

const largeDecisionAt = async (database: GatedTestDb, n: number) => {
  const [row] = v.parse(
    v.tuple([DecisionId]),
    executedRows(
      await database.execute(
        sql`SELECT overlay(overlay(md5(${`skew-decision-0-${String(n)}`}) placing '4' from 13) placing '8' from 17)::uuid::text AS id`,
      ),
    ),
  );
  return toSafeId<"caseLawDecision">(row.id);
};

/**
 * Builds the skewed population at `scale` into a fresh fixture database (a
 * clone of the migrated template: nothing else holds the large source's
 * adapter key or the generation), then freezes its physical state and
 * restores production planner statistics.
 */
export const seedSkewedFixture = async (
  database: GatedTestDb,
  scale: SkewScale,
): Promise<SkewedFixture> => {
  const parents = parentsAt(scale);
  await database.insert(corpusIndexGenerations).values({
    family: "case_law",
    generation: GENERATION,
    cluster: MANIFEST.cluster,
    manifestDigest: corpusIndexManifestDigest(MANIFEST),
    status: "building",
  });
  await seedSources(database, parents);
  for (const group of [parents.large, parents.medium, parents.small]) {
    // db-await-in-loop: three parent groups, each in bounded chunks.
    await seedDecisions(database, group);
    // db-await-in-loop: the projection rows of the same parent group.
    await withoutTriggers(database, async (tx) => {
      await seedProjection(tx, group);
    });
  }
  await withoutTriggers(database, async (tx) => {
    await seedEmptyEntity(tx);
  });
  await assertLargeParents(database, parents.large.children);
  for (const table of ["case_law_sources", ...FIXTURE_TABLES]) {
    // db-await-in-loop: PostgreSQL requires one relation per VACUUM statement.
    await database.execute(sql`VACUUM (ANALYZE) ${sql.identifier(table)}`);
  }
  // Dead tuples after the VACUUM: autovacuum is off on the fixture database.
  for (const { table, write } of [
    ...DEAD_TUPLE_UPDATES,
    ...DEAD_TUPLE_UPDATES,
  ]) {
    // db-await-in-loop: two rounds of one update per fixture table.
    await (table === "case_law_decisions"
      ? database.execute(sql.raw(write))
      : withoutTriggers(database, async (tx) => {
          await tx.execute(sql.raw(write));
        }));
  }
  // Retired last: a retired generation takes no projection writes.
  await withoutTriggers(database, async (tx) => {
    await tx.execute(sql`UPDATE corpus_index_generations
      SET status = 'retired', retired_at = ${sql.raw(FIXTURE_TIME)},
        retire_actor = 'operator:query-perf', retire_reason = 'skewed fixture'
      WHERE family = 'case_law' AND generation = ${GENERATION}`);
  });
  const medium = Array.from(
    { length: SKEW_SHAPE.mediumParents },
    (_, index) => index + 1,
  );
  await restoreProductionStats(database, "case_law_decisions", {
    large: sourceIdOf(0),
    medium: medium.map(sourceIdOf),
  });
  for (const table of [
    "corpus_index_projection_intents",
    "corpus_index_projection_states",
  ] as const) {
    // db-await-in-loop: two fixed tables, one statistics restore each.
    await restoreProductionStats(database, table, {
      large: entityIdOf(0),
      medium: medium.map(entityIdOf),
    });
  }
  await assertProductionEstimates(database);
  const largeChildren = parents.large.children;
  return {
    scale,
    generation: { family: "case_law", generation: GENERATION },
    sources: { large: sourceIdOf(0), empty: sourceIdOf(EMPTY_PARENT) },
    entities: { large: entityIdOf(0), empty: entityIdOf(EMPTY_PARENT) },
    largeWalk: {
      first: await largeDecisionAt(database, 1),
      last: await largeDecisionAt(database, largeChildren),
      tailAfter: await largeDecisionAt(database, largeChildren - TAIL_ROWS),
    },
    children: { large: largeChildren },
  };
};
