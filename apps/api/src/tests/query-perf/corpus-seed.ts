import { panic } from "better-result";
import { eq, type SQL, sql } from "drizzle-orm";
import * as v from "valibot";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  RTF_RESIDUE_RULE_ID,
  SHARED_TEXT_RULE_BASELINE_VERSIONS,
  SHARED_TEXT_RULE_CURRENT_EPOCH,
  SHARED_TEXT_RULE_CURRENT_VERSIONS,
} from "@stll/case-law-ingestion-core/shared-text-rule-identity";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import {
  PROVISION_EXTRACTION_ADMISSION_REVISION,
  PROVISION_EXTRACTION_ADMISSION_SCOPES,
} from "@stll/legal-atlas/provision-extraction-admission";

import {
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawProvisionExtractionScopes,
  caseLawSitemapChanges,
  caseLawSources,
  corpusIndexGenerations,
  STATUTE_SITEMAP_BUCKET_COUNT,
} from "@/api/db/schema";
import type { TransactionOf } from "@/api/db/scoped";
import { courtWeightMapFromSeed } from "@/api/handlers/case-law/court-weight-seed";
import { servableCandidateRevisionsStatement } from "@/api/handlers/case-law/decisions/search";
import { decisionDocketColumns } from "@/api/handlers/case-law/ingestion/pipeline/decision-docket-columns";
import { type SafeId, toSafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import {
  EVIDENCE_RETRY_CLASS,
  EVIDENCE_RETRY_HOLD_REASON,
  EVIDENCE_RETRY_STATE,
} from "@/api/lib/case-law/failure-evidence-retry-values";
import { INGESTION_FAILURE_IDENTITY_KIND } from "@/api/lib/case-law/ingestion-failure-identity";
import {
  CASE_LAW_POPULATION_FOLD_BATCH_LIMIT,
  CASE_LAW_POPULATION_MAINTENANCE_HIGH_WATER,
} from "@/api/lib/case-law/population-count-limits";
import {
  tryLockCaseLawSitemapMonth,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { SCHEDULER_BACKFILL_IDS } from "@/api/lib/scheduler/backfill-config";
import { isRecord } from "@/api/lib/type-guards";
import type {
  GatedTestClientScope,
  GatedTestDb,
} from "@/api/tests/gated-test-database";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import { coverageIndexBuildSql } from "./coverage-indexes";
import { seedStepClock, withSeededTableMaintenance } from "./seeded-tables";
import { QUERY_PERF_CONNECTION_SETTINGS } from "./settings";

/**
 * The corpus profile: public corpus tables seeded in the shape production
 * has, at a fraction of its size. Round synthetic values only; no corpus
 * content or catalog observation belongs here.
 *
 * Most case-law scenarios exist at two sizes, so a scheduled job is measured
 * once against each and must read the same pages at both: a bounded read
 * passes at any size, and a read that grows with the corpus cannot pass by
 * being measured on a small fixture.
 *
 * - quiet generations: every state applied and converged, every revision
 *   applied and long published (a converged generation, the common case);
 * - busy generations: every state queued and never applied, each with a
 *   leased revision, in an update order unrelated to the heap order, so a
 *   walk of the queue index touches one heap page per entry as it does on a
 *   table written over months.
 */
const CORPUS_SCENARIO_ROWS = 60_000;
// Outside the 00c2 coverage-source range and the provision (00c3) and replay
// (00c4) sources, so no other scenario counts these rows as its own.
const COMPLETION_SOURCE_ID = toSafeId<"caseLawSource">(
  "01990000-00c6-7000-8000-000000000001",
);
const COMPLETION_ROWS = 100_000;
/**
 * A source the background replay has caught up with: every decision stored
 * with its raw input, current parser version, and current shared-rule
 * identity, so the lag probe must rule out all work. Its id sits outside
 * the 00c2 range the coverage sources take by index, so their cleanup
 * never walks these rows.
 * The rows are listing-only, outside the published views: a published
 * decision carries search documents, and these carry none, so published they
 * would distort every per-country read of the views. The probe reads the
 * decisions table itself.
 */
const REPLAY_SOURCE_ID = toSafeId<"caseLawSource">(
  "01990000-00c4-7000-8000-000000000001",
);
const REPLAY_FIXTURE_ADAPTER_KEY = ADAPTER_KEYS.PL_UOKIK;
const REPLAY_ROWS = 100_000;
export const REPLAY_PARSER_VERSION = 3;
const FIXTURE_REFUSAL_PAYLOAD = JSON.stringify({
  record: {
    type: "decision",
    decision: {
      plainTextOutcome: {
        type: "item_build_failed",
        error: { reason: "rtf-syntax" },
      },
    },
  },
  version: 1,
});
const LISTING_ONLY_METADATA = JSON.stringify({
  _stellaPartialObservation: { isListingOnly: true },
});

export type CaseLawScenarioGeneration =
  "case_law_v5" | "case_law_v6" | "case_law_v7" | "case_law_v8" | "case_law_v9";

/**
 * The generations readers are served: the family's serving generation, and
 * the generation each flipped jurisdiction points at.
 */
export type ServedCaseLaw = {
  serving: CaseLawScenarioGeneration;
  flipped?: readonly (readonly [string, CaseLawScenarioGeneration])[];
};

type CaseLawScenario = { size: ServedCaseLaw; double?: ServedCaseLaw };

export const CASE_LAW_SCENARIOS = {
  quiet: {
    size: { serving: "case_law_v5" },
    double: { serving: "case_law_v6" },
  },
  busy: {
    size: { serving: "case_law_v7" },
    double: { serving: "case_law_v8" },
  },
  // Two jurisdictions flipped to generations of their own: three served
  // generations, each with a queue past the report's scan cap. A cap per
  // generation reads three windows; the run's budget holds one.
  servedThree: {
    size: {
      serving: "case_law_v7",
      flipped: [
        ["CZE", "case_law_v8"],
        ["SVK", "case_law_v9"],
      ],
    },
  },
} as const satisfies Record<string, CaseLawScenario>;

export const describeServed = ({ serving, flipped = [] }: ServedCaseLaw) =>
  [
    serving,
    ...flipped.map(
      ([jurisdiction, generation]) => `${jurisdiction}:${generation}`,
    ),
  ].join("+");

const SCENARIO_GENERATIONS = [
  { generation: "case_law_v5", kind: "quiet", rows: CORPUS_SCENARIO_ROWS },
  { generation: "case_law_v6", kind: "quiet", rows: 2 * CORPUS_SCENARIO_ROWS },
  { generation: "case_law_v7", kind: "busy", rows: CORPUS_SCENARIO_ROWS },
  { generation: "case_law_v8", kind: "busy", rows: 2 * CORPUS_SCENARIO_ROWS },
  { generation: "case_law_v9", kind: "busy", rows: CORPUS_SCENARIO_ROWS },
] as const satisfies readonly {
  generation: CaseLawScenarioGeneration;
  kind: "quiet" | "busy";
  rows: number;
}[];

/** The quiet generation an indexed case-law search's candidates are held in. */
export const CASE_LAW_SEARCH_GENERATION = "case_law_v5";
/** One scan round's candidates, as the corpus index returns them. */
export const CASE_LAW_SEARCH_CANDIDATE_COUNT = 300;
const CASE_LAW_SEARCH_SOURCE_ID = "01990000-00a5-7000-8000-000000000001";

export const LEGISLATION_GENERATION = "legislation_v2";
const LEGISLATION_INDEX_ID = "legislation_v2_cze";
const LEGISLATION_WORKS = 20_000;
const LEGISLATION_VERSIONS_PER_WORK = 5;
/** One page of candidates, as the corpus index returns them. */
export const LEGISLATION_CANDIDATE_COUNT = 300;
/** A name many acts print, beside more citations than one lookup takes. */
export const LEGISLATION_COMMON_NAME = "fixture code";
const LEGISLATION_COMMON_NAME_ROWS = 20_000;
const LEGISLATION_COMMON_NAME_CITATIONS = 200;
/** More Works than one shard lists, so the sitemap splits them by bucket. */
export const LEGISLATION_SITEMAP_SHARDS = STATUTE_SITEMAP_BUCKET_COUNT;

/** Rows per seed statement, inside the fixture connection's statement timeout. */
const SEED_CHUNK_ROWS = 20_000;
// Decision inserts maintain secondary indexes and run the population
// projection trigger in the same statement. Bound that work per insert.
const DECISION_SEED_CHUNK_ROWS = 5000;
const PROVISION_SEED_CHUNK_ROWS = 5000;

const LEGISLATION_SOURCE_ID = "01990000-00a0-7000-8000-000000000001";
const PROVISION_SOURCE_ID = toSafeId<"caseLawSource">(
  "01990000-00c3-7000-8000-000000000001",
);

type SeedHandle = Pick<TransactionOf<GatedTestDb>, "execute">;

/** The seeded tables whose guard triggers the fixture's writes skip. */
const GUARDED_TABLES = [
  "corpus_index_generations",
  "corpus_index_jurisdiction_serving",
  "corpus_index_projection_states",
  "corpus_index_projection_intents",
  "legislation_documents",
] as const;

/**
 * Writes rows in their final state directly. The projection tables' triggers
 * admit only the projector's own transitions (a revision starts reserved, a
 * state changes under the mutation fence), so the fixture's transaction turns
 * the tables' own triggers off around its writes, as a restore does. Foreign
 * keys and checks still apply; the rows written satisfy all of them.
 */
export const withoutTriggers = async (
  database: GatedTestDb,
  write: (tx: TransactionOf<GatedTestDb>) => Promise<void>,
) => {
  await database.transaction(async (tx) => {
    // `ENABLE TRIGGER USER` turns every trigger back to origin-only, so the
    // ones that fire in every session are read first and set back after.
    const firesAlways = v.parse(
      v.array(v.object({ relation: v.string(), name: v.string() })),
      executedRows(
        await tx.execute(sql`
          SELECT trigger.tgrelid::regclass::text AS relation,
            trigger.tgname AS name
          FROM pg_catalog.pg_trigger trigger
          WHERE trigger.tgrelid::regclass::text IN (${sql.join(
            GUARDED_TABLES.map((table) => sql`${table}`),
            sql`, `,
          )})
            AND trigger.tgenabled = 'A'
        `),
      ),
    );
    for (const table of GUARDED_TABLES) {
      // db-await-in-loop: five fixed tables; ALTER TABLE takes one table per statement.
      await tx.execute(sql.raw(`ALTER TABLE ${table} DISABLE TRIGGER USER`));
    }
    await write(tx);
    for (const table of GUARDED_TABLES) {
      // db-await-in-loop: five fixed tables; ALTER TABLE takes one table per statement.
      await tx.execute(sql.raw(`ALTER TABLE ${table} ENABLE TRIGGER USER`));
    }
    for (const { relation, name } of firesAlways) {
      // db-await-in-loop: a handful of triggers; ALTER TABLE takes one trigger per statement.
      await tx.execute(
        sql.raw(`ALTER TABLE ${relation} ENABLE ALWAYS TRIGGER "${name}"`),
      );
    }
  });
};

/**
 * Secondary indexes of the bulk-loaded tables, dropped before the load and
 * rebuilt from their own definitions after it: building an index once over
 * the loaded rows is far cheaper than maintaining a dozen of them per row.
 * Indexes that back a constraint stay, so keys and checks hold throughout.
 * The rebuild runs on the session that loaded the tables.
 */
const deferSecondaryIndexes = async (database: GatedTestDb) => {
  const definitions = v.parse(
    v.array(v.object({ name: v.string(), definition: v.string() })),
    executedRows(
      await database.execute(sql`SELECT index_class.relname AS name,
        pg_get_indexdef(entry.indexrelid) AS definition
      FROM pg_index entry
      JOIN pg_class index_class ON index_class.oid = entry.indexrelid
      JOIN pg_class table_class ON table_class.oid = entry.indrelid
      WHERE table_class.relnamespace = 'public'::regnamespace
        AND table_class.relname IN ('corpus_index_projection_states',
          'corpus_index_projection_intents', 'legislation_documents')
        AND NOT EXISTS (
          SELECT 1 FROM pg_constraint owner WHERE owner.conindid = entry.indexrelid
        )
      ORDER BY index_class.relname`),
    ),
  );
  await database.transaction(async (tx) => {
    for (const { name } of definitions) {
      // db-await-in-loop: one DROP INDEX per secondary index of three fixed tables.
      await tx.execute(sql`DROP INDEX ${sql.identifier(name)}`);
    }
  });
  return async (loader: GatedTestDb) => {
    await loader.transaction(async (tx) => {
      for (const { definition } of definitions) {
        // db-await-in-loop: one CREATE INDEX per dropped index, from its own definition.
        await tx.execute(sql.raw(definition));
      }
    });
  };
};

/** A UUID whose last group carries `n`, under a per-table prefix. */
const uuidOf = (prefix: string, n: string) =>
  `('01990000-${prefix}-7000-8000-' || lpad(to_hex(${n}), 12, '0'))::uuid`;

const generationPrefix = (generation: string) =>
  generation.replaceAll(/\D/gu, "").padStart(4, "0");

const chunks = (rows: number, chunkRows = SEED_CHUNK_ROWS) =>
  Array.from({ length: Math.ceil(rows / chunkRows) }, (_, index) => ({
    first: index * chunkRows + 1,
    last: Math.min((index + 1) * chunkRows, rows),
  }));

const seedQuietChunk = async (
  database: SeedHandle,
  generation: string,
  { first, last }: { first: number; last: number },
) => {
  const prefix = generationPrefix(generation);
  const indexId = `${generation}_cs_sk`;
  await database.execute(
    sql.raw(`
      INSERT INTO corpus_index_projection_intents
        (id, family, generation, entity_id, epoch, fingerprint, index_id, status,
         expected_document_count, append_started_at, append_committed_at,
         applied_at, created_at, updated_at)
      SELECT ${uuidOf(`9${prefix.slice(1)}`, "i")}, 'case_law', '${generation}',
        ${uuidOf(`8${prefix.slice(1)}`, "i")}, 1, lpad(to_hex(i), 64, '0'),
        '${indexId}', 'applied', 3, '2026-08-01'::timestamptz,
        '2026-08-01'::timestamptz, '2026-08-01'::timestamptz,
        '2026-08-01'::timestamptz, '2026-08-01'::timestamptz
      FROM generate_series(${first}, ${last}) AS i
    `),
  );
  await database.execute(
    sql.raw(`
      INSERT INTO corpus_index_projection_states
        (family, generation, entity_id, desired_action, desired_epoch,
         desired_fingerprint, desired_index_id, work_status, applied_action,
         applied_epoch, applied_revision, applied_fingerprint, applied_index_id,
         applied_at, created_at, updated_at)
      SELECT 'case_law', '${generation}', ${uuidOf(`8${prefix.slice(1)}`, "i")},
        'upsert', 1, lpad(to_hex(i), 64, '0'), '${indexId}', 'eligible',
        'upsert', 1, ${uuidOf(`9${prefix.slice(1)}`, "i")},
        lpad(to_hex(i), 64, '0'), '${indexId}', '2026-08-01'::timestamptz,
        '2026-08-01'::timestamptz, '2026-08-01'::timestamptz
      FROM generate_series(${first}, ${last}) AS i
    `),
  );
};

const seedBusyChunk = async (
  database: SeedHandle,
  generation: string,
  rows: number,
  { first, last }: { first: number; last: number },
) => {
  const prefix = generationPrefix(generation);
  const indexId = `${generation}_cs_sk`;
  // 7919 is prime and coprime with the row count, so the update order is a
  // permutation of the insert order that keeps no two neighbours together.
  await database.execute(
    sql.raw(`
      INSERT INTO corpus_index_projection_states
        (family, generation, entity_id, desired_action, desired_epoch,
         desired_fingerprint, desired_index_id, work_status, created_at,
         updated_at)
      SELECT 'case_law', '${generation}', ${uuidOf(`8${prefix.slice(1)}`, "i")},
        'upsert', 1, lpad(to_hex(i), 64, 'c'), '${indexId}', 'eligible',
        '2026-09-01'::timestamptz,
        '2026-09-01'::timestamptz + ((i::bigint * 7919) % ${rows}) * interval '1 second'
      FROM generate_series(${first}, ${last}) AS i
    `),
  );
  await database.execute(
    sql.raw(`
      INSERT INTO corpus_index_projection_intents
        (id, family, generation, entity_id, epoch, fingerprint, index_id, status,
         lease_token, lease_expires_at, created_at, updated_at)
      SELECT ${uuidOf(`9${prefix.slice(1)}`, "i")}, 'case_law', '${generation}',
        ${uuidOf(`8${prefix.slice(1)}`, "i")}, 1, lpad(to_hex(i), 64, 'c'),
        '${indexId}', 'reserved', gen_random_uuid(), '2026-09-02'::timestamptz,
        '2026-09-01'::timestamptz, '2026-09-01'::timestamptz
      FROM generate_series(${first}, ${last}) AS i
    `),
  );
};

/** Works with several consolidations each; every version converged. */
const seedLegislationChunk = async (
  database: SeedHandle,
  { first, last }: { first: number; last: number },
) => {
  const versions = LEGISLATION_VERSIONS_PER_WORK;
  // Row n is version ((n - 1) % versions) + 1 of work ((n - 1) / versions) + 1.
  await database.execute(
    sql.raw(`
      INSERT INTO legislation_documents
        (id, source_id, eli, title, slug, country, language, status,
         version_valid_from, version_valid_to, created_at, updated_at)
      SELECT ${uuidOf("00a2", "n")}, '${LEGISLATION_SOURCE_ID}',
        'https://legislation.example.test/eli/cz/act/' || ((n - 1) / ${versions} + 1),
        'Fixture act ' || ((n - 1) / ${versions} + 1),
        'fixture-act-' || ((n - 1) / ${versions} + 1), 'CZE', 'cs', 'current',
        DATE '2001-01-01' + (((n - 1) % ${versions}) * 730),
        CASE WHEN (n - 1) % ${versions} = ${versions - 1} THEN NULL
          ELSE DATE '2001-01-01' + (((n - 1) % ${versions}) * 730 + 729) END,
        '2026-08-01'::timestamptz, '2026-08-01'::timestamptz
      FROM generate_series(${first}, ${last}) AS n
    `),
  );
  await database.execute(
    sql.raw(`
      INSERT INTO corpus_index_projection_intents
        (id, family, generation, entity_id, epoch, fingerprint, index_id, status,
         expected_document_count, append_started_at, append_committed_at,
         applied_at, created_at, updated_at)
      SELECT ${uuidOf("00b2", "n")}, 'legislation', '${LEGISLATION_GENERATION}',
        ${uuidOf("00a2", "n")}, 1, lpad(to_hex(n), 64, '0'),
        '${LEGISLATION_INDEX_ID}', 'applied', 1, '2026-08-01'::timestamptz,
        '2026-08-01'::timestamptz, '2026-08-01'::timestamptz,
        '2026-08-01'::timestamptz, '2026-08-01'::timestamptz
      FROM generate_series(${first}, ${last}) AS n
    `),
  );
  await database.execute(
    sql.raw(`
      INSERT INTO corpus_index_projection_states
        (family, generation, entity_id, desired_action, desired_epoch,
         desired_fingerprint, desired_index_id, work_status, applied_action,
         applied_epoch, applied_revision, applied_fingerprint, applied_index_id,
         applied_at, created_at, updated_at)
      SELECT 'legislation', '${LEGISLATION_GENERATION}', ${uuidOf("00a2", "n")},
        'upsert', 1, lpad(to_hex(n), 64, '0'), '${LEGISLATION_INDEX_ID}',
        'eligible', 'upsert', 1, ${uuidOf("00b2", "n")},
        lpad(to_hex(n), 64, '0'), '${LEGISLATION_INDEX_ID}',
        '2026-08-01'::timestamptz, '2026-08-01'::timestamptz,
        '2026-08-01'::timestamptz
      FROM generate_series(${first}, ${last}) AS n
    `),
  );
};

/**
 * Folds a change log to empty in bounded batches. `fold` returns one row with
 * the batch's `folded` count and whether the log is `done`.
 */
const foldFixtureQueue = async (database: GatedTestDb, fold: SQL) => {
  let done = false;
  while (!done) {
    // db-await-in-loop: fixture preparation folds bounded batches before the measured read-only refresh.
    const row = executedRows(await database.execute(fold)).find(isRecord);
    if (
      !row ||
      typeof row["folded"] !== "number" ||
      typeof row["done"] !== "boolean"
    ) {
      panic("Invalid fixture fold result");
    }
    if (row["folded"] === 0 && !row["done"]) {
      panic("Fixture fold owner is busy");
    }
    done = row["done"];
  }
};

/**
 * An unfolded change log the size of a population burst, below the
 * maintenance high water so decision backfills stay admitted. The size is
 * fixed, so both backfill sizes read the same backlog, and the rows cancel in
 * pairs on one key, so a later fold moves no count.
 */
const POPULATION_BACKLOG_ROWS = CASE_LAW_POPULATION_MAINTENANCE_HIGH_WATER / 2;

const seedPopulationBacklog = async (database: GatedTestDb) => {
  // The fold keeps the calendar log current, so only the population burst
  // waits: maintenance admission reads the longer of the two logs.
  await foldFixtureQueue(
    database,
    sql`SELECT folded, done FROM public.fold_case_law_calendar_counts(${CASE_LAW_POPULATION_FOLD_BATCH_LIMIT})`,
  );
  await database.execute(sql`INSERT INTO case_law_population_deltas
      (kind, country, source_id, value, delta)
    SELECT 'court', 'CZE', ${PROVISION_SOURCE_ID}::uuid, 'Fixture court',
      CASE WHEN n % 2 = 1 THEN 1 ELSE -1 END
    FROM generate_series(1, 2 * greatest(0, (${POPULATION_BACKLOG_ROWS}::integer
      - (SELECT count(*)::integer FROM case_law_population_deltas) + 1) / 2)) AS n
    ORDER BY n`);
  await database.execute(sql`VACUUM (ANALYZE) case_law_population_deltas`);
};

/** Grow the source rows read by the bounded provision-state run. */
export const seedProvisionBackfillRows = async (
  database: GatedTestDb,
  rows: number,
) => {
  await database.execute(sql`INSERT INTO case_law_sources
      (id, adapter_key, name, descriptor)
    VALUES (${PROVISION_SOURCE_ID}, ${ADAPTER_KEYS.CZ_NS},
      'Provision read budget fixture',
      '{"license":"restricted","allowsDerivedAi":false,"attribution":null,"allowsRedistribution":false}'::jsonb) ON CONFLICT (id) DO NOTHING`);

  for (const { first, last } of chunks(rows, PROVISION_SEED_CHUNK_ROWS)) {
    const decisions = Array.from({ length: last - first + 1 }, (_, index) => {
      const n = first + index;
      const caseNumber = `provision-${String(n)}`;
      return {
        // Sort before the completion fixture's MD5 keys and sitemap decisions.
        id: toSafeId<"caseLawDecision">(
          `00000000-00b0-7000-8000-${n.toString(16).padStart(12, "0")}`,
        ),
        sourceId: PROVISION_SOURCE_ID,
        ...decisionDocketColumns({
          caseNumber,
          caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
          country: "CZE",
        }),
        court: "Fixture court",
        country: "CZE",
        language: "cs",
        decisionDate: "2020-01-01",
        metadata: {},
      };
    });
    // db-await-in-loop: bounded seed chunks keep each statement inside the fixture's statement timeout.
    await database
      .insert(caseLawDecisions)
      .values(decisions)
      .onConflictDoNothing({ target: caseLawDecisions.id });
  }
  await database.execute(sql`DELETE FROM case_law_provision_repair_cursors`);
  await database.execute(sql`DELETE FROM case_law_provision_scope_transitions`);
  await database.transaction(async (tx) => {
    await tx.execute(
      sql`ALTER TABLE case_law_provision_extraction_scopes DISABLE TRIGGER USER`,
    );
    await tx.execute(
      sql`ALTER TABLE case_law_provision_admission DISABLE TRIGGER USER`,
    );
    await tx.execute(sql`DELETE FROM case_law_provision_extraction_scopes`);
    await tx.execute(sql`DELETE FROM case_law_provision_admission`);
    await tx.execute(
      sql`ALTER TABLE case_law_provision_admission ENABLE TRIGGER USER`,
    );
    await tx.execute(
      sql`ALTER TABLE case_law_provision_extraction_scopes ENABLE TRIGGER USER`,
    );
  });
  await database.execute(sql`DELETE FROM database_backfill_states
    WHERE name = 'caseLaw.backfillProvisionState.minutely'`);
  await database.execute(sql`INSERT INTO case_law_provision_admission (key, revision)
    VALUES ('global', ${PROVISION_EXTRACTION_ADMISSION_REVISION})`);
  await database.insert(caseLawProvisionExtractionScopes).values(
    PROVISION_EXTRACTION_ADMISSION_SCOPES.map(({ jurisdiction, language }) => ({
      country: jurisdiction,
      language,
      status: "active" as const,
      generation: 1,
    })),
  );
  await database.execute(sql`INSERT INTO case_law_provision_repair_cursors
    (name, completed_at) VALUES ('scope-bootstrap', now())`);
  await seedPopulationBacklog(database);
  await database.execute(sql`VACUUM (ANALYZE) case_law_decisions`);
};

/** Grow the partial-index population read by the expression-id backfill. */
export const seedExpressionIdBackfillRows = async (
  database: GatedTestDb,
  rows: number,
) => {
  const first = LEGISLATION_WORKS * LEGISLATION_VERSIONS_PER_WORK + 1;
  await database.execute(
    sql.raw(`
    INSERT INTO legislation_documents
      (id, source_id, eli, title, country, language, status, metadata,
       created_at, updated_at)
    SELECT ${uuidOf("00a2", "n")}, '${LEGISLATION_SOURCE_ID}',
      'https://legislation.example.test/eli/cz/backfill/' || n,
      'Backfill fixture act ' || n, 'CZE', 'cs', 'current', '{}'::jsonb,
      '2026-08-01'::timestamptz, '2026-08-01'::timestamptz
    FROM generate_series(${first}, ${rows}) AS n
    ON CONFLICT (id) DO NOTHING
  `),
  );
  await database.execute(sql`VACUUM (ANALYZE) legislation_documents`);
};

export const PROVISION_BACKFILL_SIZES = {
  base: 20_000,
  double: 40_000,
} as const;

export const EXPRESSION_ID_BACKFILL_SIZES = {
  base: LEGISLATION_WORKS * LEGISLATION_VERSIONS_PER_WORK,
  double: LEGISLATION_WORKS * LEGISLATION_VERSIONS_PER_WORK * 2,
} as const;

/**
 * Serves case law from `served`: `serving` becomes the family's serving
 * generation (the others are building) and each flipped jurisdiction points
 * at its generation, replacing any earlier pointers.
 */
export const serveCaseLaw = async (
  database: GatedTestDb,
  { serving, flipped = [] }: ServedCaseLaw,
) => {
  await withoutTriggers(database, async (tx) => {
    await tx.execute(sql`UPDATE corpus_index_generations SET status = 'building'
      WHERE family = 'case_law' AND status = 'serving'`);
    await tx.execute(sql`UPDATE corpus_index_generations SET status = 'serving'
      WHERE family = 'case_law' AND generation = ${serving}`);
    await tx.execute(
      sql`DELETE FROM corpus_index_jurisdiction_serving WHERE family = 'case_law'`,
    );
    for (const [jurisdiction, generation] of flipped) {
      // db-await-in-loop: a scenario flips at most a handful of jurisdictions.
      await tx.execute(sql`INSERT INTO corpus_index_jurisdiction_serving
        (family, jurisdiction, generation, from_generation)
        VALUES ('case_law', ${jurisdiction}, ${generation}, ${serving})`);
    }
  });
};

/**
 * Served sources with the facet counts the browse pages keep per source: one
 * country, their courts and their decision years. Court counts grow from a
 * small specialised court to a large court system, so the facet table holds
 * thousands of rows and a source's facets are read the way they are served.
 */
// Source adapter keys are unique; cz-ns belongs to the provision scenario, and
// migrations already hold a row for every Austrian RIS source.
const FACET_SOURCE_KEYS = [
  ADAPTER_KEYS.CZ_REGIONAL,
  ADAPTER_KEYS.CZ_NSS,
  ADAPTER_KEYS.CZ_US,
  ADAPTER_KEYS.SK_COURTS,
  ADAPTER_KEYS.PL_COURTS,
  ADAPTER_KEYS.HU_BHGY,
] as const;
const FACET_COURTS_BASE = 50;
const FACET_COURTS_STEP = 150;
const FACET_COURT_HEAVY_SOURCE_BUCKETS = 3000;
const FACET_FIRST_YEAR = 1900;
const FACET_YEARS = 131;
const COVERAGE_DECISION_FIRST_YEAR = 1956;
const COVERAGE_DECISION_YEARS = 70;

const FACET_SOURCES = FACET_SOURCE_KEYS.map((adapterKey, index) => ({
  adapterKey,
  index,
  sourceId: `01990000-00c2-7000-8000-${(index + 1).toString(16).padStart(12, "0")}`,
  country: `XF${String.fromCodePoint(65 + index)}`,
  courts:
    index === FACET_SOURCE_KEYS.length - 1
      ? FACET_COURT_HEAVY_SOURCE_BUCKETS
      : FACET_COURTS_BASE + FACET_COURTS_STEP * index,
}));

const seedBrowseFacetCounts = async (database: GatedTestDb) => {
  for (const {
    adapterKey,
    index,
    sourceId,
    country,
    courts,
  } of FACET_SOURCES) {
    // db-await-in-loop: six fixed sources, each with its own facet rows.
    await database.execute(sql`INSERT INTO case_law_sources (id, adapter_key, name, enabled)
      VALUES (${sourceId}::uuid, ${adapterKey}, ${`Facet fixture ${String(index + 1)}`}, false)`);
    // db-await-in-loop: the source's facets follow the source row they reference.
    await database.execute(sql`INSERT INTO case_law_browse_facet_counts
      (kind, country, source_id, value, total)
      SELECT 'country', ${country}, ${sourceId}::uuid, ${country}, 1000
      UNION ALL
      SELECT 'court', ${country}, ${sourceId}::uuid, 'Facet court ' || n, 1 + n % 97
      FROM generate_series(1, ${courts}) n
      UNION ALL
      SELECT 'year', ${country}, ${sourceId}::uuid, (${FACET_FIRST_YEAR - 1}::integer + n)::text, 1 + n % 41
      FROM generate_series(1, ${FACET_YEARS}) n
      ON CONFLICT DO NOTHING`);
  }
};

/** The country whose admitted courts the court catalog page reads. */
export const COURT_CATALOG_COUNTRY = "XCC";
const COURT_CATALOG_COURTS = 3000;
const COURT_CATALOG_SOURCE_IDS = [
  "01990000-00c4-7000-8000-000000000001",
  "01990000-00c4-7000-8000-000000000002",
  "01990000-00c4-7000-8000-000000000003",
] as const;

/**
 * A country of many courts, each held by every one of three sources, as the
 * folded population counts hold them: the court catalog reads one page of
 * them, so the rows past the page are what it must not read.
 */
export const seedCourtCatalogPopulation = async (database: GatedTestDb) => {
  for (const [index, sourceId] of COURT_CATALOG_SOURCE_IDS.entries()) {
    // db-await-in-loop: three fixed sources, each with its own court rows.
    await database.execute(sql`INSERT INTO case_law_sources (id, adapter_key, name, enabled)
      VALUES (${sourceId}::uuid, ${`query-perf-court-catalog-${String(index + 1)}`},
        ${`Court catalog fixture ${String(index + 1)}`}, false)
      ON CONFLICT (id) DO NOTHING`);
    // db-await-in-loop: the source's court rows follow the source row they reference.
    await database.execute(sql`INSERT INTO case_law_population_counts
      (kind, country, source_id, value, total)
      SELECT 'court', ${COURT_CATALOG_COUNTRY}, ${sourceId}::uuid,
        'Catalog court ' || lpad(n::text, 5, '0'), 1 + n % 53
      FROM generate_series(1, ${COURT_CATALOG_COURTS}) n
      ON CONFLICT DO NOTHING`);
  }
  await database.execute(sql`VACUUM (ANALYZE) case_law_population_counts`);
};

/**
 * The projection lane: the scenario generations, then the legislation
 * documents, then the indexes deferred on their tables. It writes only the
 * projection and legislation tables, which the decision lane never touches,
 * so each table is written by one session, in the order one session would
 * write it.
 */
const seedProjectionLane = async (
  database: GatedTestDb,
  rebuildIndexes: (loader: GatedTestDb) => Promise<void>,
) => {
  const lap = seedStepClock("corpus projections");
  for (const { generation, kind, rows } of SCENARIO_GENERATIONS) {
    for (const chunk of chunks(rows)) {
      // db-await-in-loop: bounded seed chunks keep each statement inside the fixture's statement timeout.
      await withoutTriggers(database, async (tx) => {
        await (kind === "quiet"
          ? seedQuietChunk(tx, generation, chunk)
          : seedBusyChunk(tx, generation, rows, chunk));
      });
    }
  }
  lap("scenario generations");
  await database.execute(sql`INSERT INTO legislation_sources (id, adapter_key, name)
    VALUES (${LEGISLATION_SOURCE_ID}, 'read-budget-fixture', 'Read budget fixture')`);
  for (const chunk of chunks(
    LEGISLATION_WORKS * LEGISLATION_VERSIONS_PER_WORK,
  )) {
    // db-await-in-loop: bounded seed chunks keep each statement inside the fixture's statement timeout.
    await withoutTriggers(database, async (tx) => {
      await seedLegislationChunk(tx, chunk);
    });
  }
  // One row for every fifth version, so the name's rows lie across the acts.
  await database.execute(sql`INSERT INTO legislation_work_names
      (id, document_id, country, derived_name, derivation, cited_key, match_key)
    SELECT ${sql.raw(uuidOf("00a6", "i"))},
      ${sql.raw(uuidOf("00a2", `(i * ${LEGISLATION_VERSIONS_PER_WORK})`))},
      'CZE', ${LEGISLATION_COMMON_NAME}, 'derived_from_citation',
      ((i * 61) % ${LEGISLATION_COMMON_NAME_CITATIONS}::integer)::text || ' 2000 sb',
      ${LEGISLATION_COMMON_NAME}
    FROM generate_series(1, ${LEGISLATION_COMMON_NAME_ROWS}::integer) AS i`);
  lap("legislation documents");
  await rebuildIndexes(database);
  lap("secondary index rebuild");
};

/**
 * The decision lane: the completion and replay decisions, the replay
 * evidence, and the completion receipts and withdrawals. Its writes, and the
 * rows the decision triggers derive from them, stay out of the projection
 * and legislation tables, so it needs none of their guard triggers off.
 */
const seedDecisionLane = async (database: GatedTestDb) => {
  const lap = seedStepClock("corpus decisions");
  await database.execute(sql`INSERT INTO case_law_sources (id, adapter_key, name, enabled)
    VALUES (${COMPLETION_SOURCE_ID}, ${ADAPTER_KEYS.EU_ECJ}, 'Completion query fixture', false)`);
  for (const chunk of chunks(COMPLETION_ROWS, DECISION_SEED_CHUNK_ROWS)) {
    // db-await-in-loop: bounded seed chunks keep each statement inside the fixture's statement timeout.
    await database.execute(sql`INSERT INTO case_law_decisions
      (id, source_id, case_number, country, court, language, parser_version, source_hash)
      SELECT overlay(overlay(md5(${COMPLETION_SOURCE_ID}::text || '-' || n::text) placing '4' from 13) placing '8' from 17)::uuid,
        ${COMPLETION_SOURCE_ID}, 'completion-' || n::text, 'EUR', 'fixture', 'en', 2, 'finished'
      FROM generate_series(${chunk.first}, ${chunk.last}) AS n`);
  }
  lap("completion decisions");
  await database.execute(sql`INSERT INTO case_law_sources (id, adapter_key, name, enabled)
    VALUES (${REPLAY_SOURCE_ID}, ${REPLAY_FIXTURE_ADAPTER_KEY}, 'Replay probe fixture', false)`);
  for (const chunk of chunks(REPLAY_ROWS, DECISION_SEED_CHUNK_ROWS)) {
    // db-await-in-loop: bounded seed chunks keep each statement inside the fixture's statement timeout.
    await database.execute(sql`INSERT INTO case_law_decisions
      (id, source_id, source_document_id, case_number, country, court, language, parser_version,
        source_hash, source_hash_version, source_raw_s3_key,
        parsed_source_hash, parsed_source_hash_version, parsed_source_raw_s3_key,
        shared_text_rule_epoch, shared_text_rule_versions, metadata)
      SELECT overlay(overlay(md5(${REPLAY_SOURCE_ID}::text || '-' || n::text) placing '4' from 13) placing '8' from 17)::uuid,
        ${REPLAY_SOURCE_ID}, 'replay-' || n::text, 'replay-' || n::text, 'POL', 'fixture', 'pl',
        ${REPLAY_PARSER_VERSION}, 'stored-' || n::text, 1, 'case-law/raw/replay-' || n::text,
        'stored-' || n::text, 1, 'case-law/raw/replay-' || n::text,
        ${SHARED_TEXT_RULE_CURRENT_EPOCH}, ${JSON.stringify(SHARED_TEXT_RULE_CURRENT_VERSIONS)}::text::jsonb,
        ${LISTING_ONLY_METADATA}::text::jsonb
      FROM generate_series(${chunk.first}, ${chunk.last}) AS n`);
  }
  lap("replay decisions");
  // Keep evidence spread across sources to model a correlated read. These
  // sources hold private evidence and have no public catalog entries.
  await database.execute(sql`WITH other_sources AS (
    INSERT INTO case_law_sources (id, adapter_key, name, enabled, descriptor)
    SELECT overlay(overlay(md5('query-perf-evidence-' || n::text) placing '4' from 13) placing '8' from 17)::uuid,
      'query-perf-evidence-' || n::text, 'Replay evidence fixture', false,
      '{"license":"restricted","allowsDerivedAi":false,"attribution":null,"allowsRedistribution":false}'::jsonb
    FROM generate_series(1, 32) AS n
    RETURNING id AS source_id
  ), fixture_evidence AS (
    SELECT ${REPLAY_SOURCE_ID}::uuid AS source_id, n, 'replay-' || n::text AS document_id
    FROM generate_series(1, 32) AS n
    UNION ALL
    SELECT ${REPLAY_SOURCE_ID}::uuid, 33, NULL
    UNION ALL
    SELECT other.source_id, n, 'other-replay-' || n::text
    FROM other_sources AS other
    CROSS JOIN generate_series(1, 128) AS n
  )
  INSERT INTO case_law_ingestion_failure_evidence (
    source_id, record_identity, identity_kind, source_document_id, payload_hash,
    observation_order, observed_at, payload, error_type, refused_text_rule,
    refused_text_rule_version, retry_class, retry_state, retry_hold_reason, legacy_refusal_checked_at
  )
  SELECT source_id, coalesce(document_id, 'anonymous-refusal'),
    CASE WHEN document_id IS NULL THEN ${INGESTION_FAILURE_IDENTITY_KIND.CAPTURED_INPUT}::text
      ELSE ${INGESTION_FAILURE_IDENTITY_KIND.SOURCE_DOCUMENT}::text END,
    document_id, encode(sha256(convert_to(${FIXTURE_REFUSAL_PAYLOAD}, 'UTF8')), 'hex'), n,
    TIMESTAMPTZ '2026-01-01 00:00:00+00', ${FIXTURE_REFUSAL_PAYLOAD}, 'rtf-syntax',
    ${RTF_RESIDUE_RULE_ID}, ${SHARED_TEXT_RULE_BASELINE_VERSIONS[RTF_RESIDUE_RULE_ID]},
    ${EVIDENCE_RETRY_CLASS.PERMANENT}, ${EVIDENCE_RETRY_STATE.HELD},
    ${EVIDENCE_RETRY_HOLD_REASON.PERMANENT_REFUSAL}, TIMESTAMPTZ '2026-01-01 00:00:00+00'
  FROM fixture_evidence`);
  const [published] = v.parse(
    v.tuple([v.object({ rows: v.number() })]),
    executedRows(
      await database.execute(sql`SELECT count(*)::integer AS rows
        FROM case_law_published_decisions WHERE source_id = ${REPLAY_SOURCE_ID}`),
    ),
  );
  if (published.rows !== 0) {
    panic(
      "The replay fixture's decisions must stay out of the published views",
    );
  }
  lap("replay evidence");
  await database.execute(sql`INSERT INTO eu_completion_receipts
    (id, source_id, decision_id, mode, parser_version, status, completion_source_hash, completed_at)
    SELECT 'finished-' || id::text, source_id, id, 'dry-run', 2, 'dry-run', source_hash, now()
    FROM case_law_decisions WHERE source_id = ${COMPLETION_SOURCE_ID}`);
  await database.execute(sql`INSERT INTO case_law_index_jobs (id, decision_id, operation, status)
    SELECT overlay(overlay(md5('withdrawal-' || id::text) placing '4' from 13) placing '8' from 17)::uuid, id, 'withdraw', 'succeeded'
    FROM case_law_decisions WHERE source_id = ${COMPLETION_SOURCE_ID}`);
  lap("completion receipts and withdrawals");
};

/**
 * Seeds the corpus. The projection and decision lanes write disjoint tables,
 * so they run at once on two sessions; each table still receives the same
 * statements in the same order, so it holds the same rows in the same heap
 * order as a sequential seed writes.
 */
export const seedCorpusReadBudgets = async (
  database: GatedTestDb,
  openClient: GatedTestClientScope["openClient"],
) =>
  await withSeededTableMaintenance(database, async () => {
    const lap = seedStepClock("corpus");
    await database.insert(corpusIndexGenerations).values([
      ...SCENARIO_GENERATIONS.map(({ generation }) => ({
        family: "case_law" as const,
        generation,
        cluster: "q09" as const,
        manifestDigest: corpusIndexManifestDigest(
          CORPUS_INDEX_MANIFESTS[generation],
        ),
        status: "building" as const,
      })),
      {
        family: "legislation" as const,
        generation: LEGISLATION_GENERATION,
        cluster: "q09" as const,
        manifestDigest: corpusIndexManifestDigest(
          CORPUS_INDEX_MANIFESTS[LEGISLATION_GENERATION],
        ),
        status: "serving" as const,
      },
    ]);
    const rebuildIndexes = await deferSecondaryIndexes(database);
    lap("generation rows and secondary index drop");
    const { db: projections, sql: projectionClient } = openClient({
      connection: QUERY_PERF_CONNECTION_SETTINGS,
    });
    try {
      const lanes = await Promise.allSettled([
        seedProjectionLane(projections, rebuildIndexes),
        seedDecisionLane(database),
      ]);
      for (const lane of lanes) {
        if (lane.status === "rejected") {
          throw lane.reason;
        }
      }
    } finally {
      // The seeded database is a template for later clones, which need it
      // free of other sessions.
      await projectionClient.close();
    }
    lap("projection and decision lanes");
    await seedBrowseFacetCounts(database);
    lap("browse facet counts");
    const works = Array.from(
      { length: LEGISLATION_CANDIDATE_COUNT },
      // Spread over the works, as hits for a common term are.
      (_, index) => ((index * 61) % LEGISLATION_WORKS) + 1,
    );
    const candidateIds: SafeId<"legislationDocument">[] = works.map((work) =>
      toSafeId<"legislationDocument">(
        `01990000-00a2-7000-8000-${(work * LEGISLATION_VERSIONS_PER_WORK).toString(16).padStart(12, "0")}`,
      ),
    );
    // One scan round of an indexed case-law search: published decisions the
    // quiet generation holds an applied copy of, spread over its states as a
    // common term's hits are.
    await database.execute(sql`INSERT INTO case_law_sources (id, adapter_key, name, enabled)
      VALUES (${CASE_LAW_SEARCH_SOURCE_ID}::uuid, 'query-perf-search', 'Search candidate fixture', false)`);
    const searchStates = Array.from(
      { length: CASE_LAW_SEARCH_CANDIDATE_COUNT },
      (_, index) => ((index * 197) % CORPUS_SCENARIO_ROWS) + 1,
    );
    await database.execute(sql`INSERT INTO case_law_decisions
      (id, source_id, case_number, country, court, language)
      SELECT ${sql.raw(uuidOf(`8${generationPrefix(CASE_LAW_SEARCH_GENERATION).slice(1)}`, "i"))},
        ${CASE_LAW_SEARCH_SOURCE_ID}::uuid, 'search-' || i::text, 'CZE', 'Nejvyšší soud', 'cs'
      FROM unnest(${sql.raw(`ARRAY[${searchStates.join(",")}]`)}::integer[]) AS i`);
    const caseLawSearchCandidateIds = searchStates.map((state) =>
      toSafeId<"caseLawDecision">(
        `01990000-8${generationPrefix(CASE_LAW_SEARCH_GENERATION).slice(1)}-7000-8000-${state.toString(16).padStart(12, "0")}`,
      ),
    );
    // The measurement reads one row per requested id whether or not it is
    // admitted; the fixture is only meaningful if the read admits every one.
    const admitted = await servableCandidateRevisionsStatement(
      asTestRaw<CaseLawPublicReadTransaction>(database),
      {
        body: { country: "CZE" },
        courtWeights: courtWeightMapFromSeed(),
        generation: CASE_LAW_SEARCH_GENERATION,
        ids: caseLawSearchCandidateIds,
      },
    );
    if (
      admitted.filter(({ row }) => (row?.appliedRevision ?? null) !== null)
        .length !== CASE_LAW_SEARCH_CANDIDATE_COUNT
    ) {
      panic("The search candidate fixture must be admitted in full");
    }
    const quoteSourceId = toSafeId<"caseLawSource">(
      "01990000-00a3-7000-8000-000000000001",
    );
    const quoteDecisionId = toSafeId<"caseLawDecision">(
      "01990000-00a4-7000-8000-000000000001",
    );
    await database.insert(caseLawSources).values({
      id: quoteSourceId,
      name: "Quote budget fixture",
      adapterKey: QUOTE_FIXTURE_ADAPTER_KEY,
      enabled: false,
    });
    await database.insert(caseLawDecisions).values({
      id: quoteDecisionId,
      sourceId: quoteSourceId,
      country: "CZE",
      court: "Nejvyšší soud",
      language: "cs",
      caseNumber: "1 Test 1/2026",
      fulltext: "Stored decision text.",
    });
    // A decision as a row write finds it: a docket key and the identifiers
    // an ingested decision holds, for the resolution write's snapshot.
    const resolutionSnapshotDecisionId = toSafeId<"caseLawDecision">(
      "01990000-00a4-7000-8000-000000000002",
    );
    await database.insert(caseLawDecisions).values({
      id: resolutionSnapshotDecisionId,
      sourceId: quoteSourceId,
      country: "CZE",
      court: "Nejvyšší soud",
      language: "cs",
      caseNumber: "21 Cdo 5/2019",
      citationKey: "21cdo/5/2019",
      decisionDate: "2019-01-01",
      fulltext: "Stored decision text.",
    });
    await database.insert(caseLawDecisionIdentifiers).values(
      [
        {
          type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
          value: "21 Cdo 5/2019",
          normalizedValue: "21cdo/5/2019",
        },
        {
          type: DECISION_IDENTIFIER_TYPES.ECLI,
          value: "ECLI:CZ:NS:2019:21.CDO.5.2019.1",
          normalizedValue: "ecli:cz:ns:2019:21.cdo.5.2019.1",
        },
      ].map((identifier) => ({
        ...identifier,
        decisionId: resolutionSnapshotDecisionId,
      })),
    );
    // Every stored decision states at least its docket, so the identifiers
    // table is as large as the decisions table in production. The replay
    // decisions state theirs here; with only the fixture's two rows the
    // planner would read the table whole, which no production plan does.
    await database.execute(sql`INSERT INTO case_law_decision_identifiers
      (decision_id, type, value, normalized_value)
      SELECT id, ${DECISION_IDENTIFIER_TYPES.CASE_NUMBER}, case_number,
        lower(case_number)
      FROM case_law_decisions WHERE source_id = ${REPLAY_SOURCE_ID}`);
    lap("search and quote candidates");
    return {
      candidateIds,
      caseLawSearchCandidateIds,
      completionSourceId: COMPLETION_SOURCE_ID,
      quoteDecisionId,
      resolutionSnapshotDecisionId,
      replayAdapterKey: REPLAY_FIXTURE_ADAPTER_KEY,
      replaySourceId: REPLAY_SOURCE_ID,
    };
  });

export type CorpusReadBudgetSeed = Awaited<
  ReturnType<typeof seedCorpusReadBudgets>
>;

type SeedSitemapReadBudgetOptions = {
  database: GatedTestDb;
  served: ServedCaseLaw;
  openClient: GatedTestClientScope["openClient"];
};

/** The sitemap fixture's source; any registered adapter serves, its rows are synthetic. */
const SITEMAP_FIXTURE_ADAPTER_KEY = ADAPTER_KEYS.CZ_REGIONAL;

/** The quote fixture's source; no other fixture uses this adapter. */
const QUOTE_FIXTURE_ADAPTER_KEY = ADAPTER_KEYS.UK_FCL;

/** One available dirty month beside a growing backlog held by another run. */
export const seedSitemapReadBudget = async ({
  database,
  served: { serving },
  openClient,
}: SeedSitemapReadBudgetOptions) => {
  const scenario =
    SCENARIO_GENERATIONS.find(({ generation }) => generation === serving) ??
    panic(`Unknown sitemap scenario ${serving}`);
  const sourceId = "01990000-00c0-7000-8000-000000000001";
  // A registered adapter key: the coverage refresh reads every source through
  // the adapter registry, and an unregistered key is reported as an error.
  await database.execute(sql`INSERT INTO case_law_sources (id, adapter_key, name, enabled)
    VALUES (${sourceId}::uuid, ${SITEMAP_FIXTURE_ADAPTER_KEY}, 'Sitemap fixture', false)
    ON CONFLICT (id) DO NOTHING`);
  await database.execute(
    sql`DELETE FROM case_law_decisions WHERE source_id = ${sourceId}::uuid`,
  );
  const chunkRows = DECISION_SEED_CHUNK_ROWS;
  for (let first = 1; first <= scenario.rows; first += chunkRows) {
    const last = Math.min(first + chunkRows - 1, scenario.rows);
    // Synthetic seed rows form no case files.
    await database.execute(sql`INSERT INTO case_law_decisions
      (id, source_id, country, court, language, case_number, docket_family_key, decision_date)
      SELECT ('01990000-00c1-7000-8000-' || lpad(to_hex(i), 12, '0'))::uuid,
        ${sourceId}::uuid, CASE WHEN i = 1 THEN 'XQT' ELSE 'XQN' END,
        'Fixture court', 'xx', i::text, NULL, DATE '2024-01-01'
      FROM generate_series(${first}, ${last}) i`);
  }
  // A source carries court facet counts, as every served source does; the
  // coverage read without them is measured in its own profile (coverage.test.ts).
  await database.execute(
    sql`DELETE FROM case_law_browse_facet_counts WHERE source_id = ${sourceId}::uuid`,
  );
  await database.execute(sql`INSERT INTO case_law_browse_facet_counts
    (kind, country, source_id, value, total)
    SELECT 'court', country, source_id, court, count(*)::integer
    FROM case_law_decisions WHERE source_id = ${sourceId}::uuid
    GROUP BY country, source_id, court`);
  // Existing shards represent the unrelated, previously refreshed months.
  await database.execute(sql`DELETE FROM case_law_sitemap_shards`);
  await database.execute(sql`INSERT INTO case_law_sitemap_shards
    (country, year, month, bucket, total, last_modified_at)
    SELECT 'XQN', (1000 + i / 12)::text, lpad((1 + i % 12)::text, 2, '0'),
      'all', 1, '2026-01-01'::timestamptz FROM generate_series(1, ${scenario.rows}) i`);
  await database.execute(sql`DELETE FROM case_law_sitemap_refresh_cursor`);
  await database.execute(sql`DELETE FROM case_law_sitemap_drain_progress`);
  await database.execute(sql`DELETE FROM case_law_sitemap_changes`);
  // Many committed changes of the same month exercise the bounded queue
  // discovery and retirement without adding dirty months.
  for (let change = 0; change < 2000; change += 1) {
    // db-await-in-loop: each change needs its own committed transaction id so
    // it is visible below the measured run's snapshot xmin.
    await database.execute(sql`INSERT INTO case_law_sitemap_changes (country, year, month)
      VALUES ('XQT', '2024', '01')`);
  }
  await database.execute(sql`INSERT INTO case_law_sitemap_changes (country, year, month, xact)
    SELECT 'XQN', '2024', '01', (2000000 + i)::text::xid8
    FROM generate_series(1, ${scenario.rows}) i`);
  await database.execute(sql`VACUUM (ANALYZE) case_law_decisions`);
  await database.execute(sql`VACUUM (ANALYZE) case_law_browse_facet_counts`);
  await database.execute(sql`VACUUM (ANALYZE) case_law_sitemap_shards`);
  await database.execute(sql`VACUUM (ANALYZE) case_law_sitemap_changes`);
  const acquired = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const holding = withAggregateTransaction(openClient().db, async (tx) => {
    if (
      !(await tryLockCaseLawSitemapMonth({
        tx,
        month: { country: "XQN", year: "2024", month: "01" },
      }))
    ) {
      panic("Sitemap fixture backlog month is already held");
    }
    acquired.resolve(undefined);
    await release.promise;
  });
  await Promise.race([
    acquired.promise,
    holding.then(() => panic("Sitemap fixture lock released before capture")),
  ]);
  return async () => {
    release.resolve(undefined);
    await holding;
  };
};

/** Whether the sitemap measurement retired at least one visible fixture change. */
export const sitemapRefreshRetiredChanges = async (database: GatedTestDb) =>
  (await database.$count(
    caseLawSitemapChanges,
    eq(caseLawSitemapChanges.country, "XQT"),
  )) < 2000;

/**
 * The rows the coverage refresh writes: its summary, its backfill checkpoint
 * and its audit runs. Table names are code constants.
 */
const COVERAGE_REFRESH_STATE = [
  { table: "case_law_coverage_summaries", where: sql`true` },
  {
    table: "database_backfill_states",
    where: sql`name = ${SCHEDULER_BACKFILL_IDS.coverage}`,
  },
  {
    table: "system_audit_runs",
    where: sql`actor = 'system:case-law-coverage-refresh'`,
  },
] as const;

/** Every row the coverage refresh owns, exactly as stored, per table. */
export const readCoverageRefreshState = async (database: GatedTestDb) => {
  const state: Record<string, string> = {};
  for (const { table, where } of COVERAGE_REFRESH_STATE) {
    // db-await-in-loop: three fixed tables, read one at a time on one connection.
    const row = executedRows(
      await database.execute(sql`SELECT coalesce(
          jsonb_agg(to_jsonb(stored) ORDER BY to_jsonb(stored)::text),
          '[]'::jsonb
        )::text AS rows
        FROM ${sql.raw(table)} AS stored WHERE ${where}`),
    ).at(0);
    const rows =
      typeof row === "object" && row !== null && "rows" in row
        ? row.rows
        : undefined;
    state[table] =
      typeof rows === "string" ? rows : panic(`Unreadable ${table} state`);
  }
  return state;
};

/** The refresh ran its computation: its summary row is stored. */
export const coverageRefreshWroteSummary = async (database: GatedTestDb) =>
  (await readCoverageRefreshState(database))["case_law_coverage_summaries"] !==
  "[]";

const replaceCoverageRefreshState = async (
  database: GatedTestDb,
  state: Readonly<Record<string, string>>,
) => {
  for (const { table, where } of COVERAGE_REFRESH_STATE) {
    // db-await-in-loop: three fixed tables, replaced one at a time on one connection.
    await database.execute(sql`DELETE FROM ${sql.raw(table)} WHERE ${where}`);
    // db-await-in-loop: the table's stored rows go back right after its delete.
    await database.execute(sql`INSERT INTO ${sql.raw(table)}
      SELECT * FROM jsonb_populate_recordset(
        NULL::${sql.raw(table)},
        ${state[table] ?? panic(`No ${table} state to restore`)}::text::jsonb
      )`);
  }
};

const COVERAGE_DECISION_ID_PREFIX = "01990000-00c3-7000-8000-";

/**
 * Read measurements start after fixture writes have reached the persisted
 * owners: the population and calendar logs, folded together as the fold task
 * folds them.
 */
const foldFixturePopulation = async (database: GatedTestDb) => {
  await foldFixtureQueue(
    database,
    sql`
      SELECT population.folded + calendar.folded AS folded,
        population.done AND calendar.done AS done
      FROM public.fold_case_law_population_counts(${CASE_LAW_POPULATION_FOLD_BATCH_LIMIT}) population,
        public.fold_case_law_calendar_counts(${CASE_LAW_POPULATION_FOLD_BATCH_LIMIT}) calendar
    `,
  );
};

/**
 * The served sources' published decisions at the scenario's size, spread over
 * their facet courts and years, with the online coverage indexes production
 * builds on them. Ids are positional, so moving between sizes writes only the
 * difference.
 */
const seedCoverageDecisions = async ({
  database,
  served: { serving },
}: SeedSitemapReadBudgetOptions) => {
  const { rows } =
    SCENARIO_GENERATIONS.find(({ generation }) => generation === serving) ??
    panic(`Unknown coverage scenario ${serving}`);
  const lap = seedStepClock(`coverage ${serving}`);
  for (const build of coverageIndexBuildSql("public")) {
    // db-await-in-loop: four fixed index builds, one statement each.
    await database.execute(sql.raw(build));
  }
  const sources = sql.join(
    FACET_SOURCES.map(({ sourceId }) => sql`${sourceId}::uuid`),
    sql`, `,
  );
  const slots = sql.join(
    FACET_SOURCES.map(
      ({ index, sourceId, country, courts }) =>
        sql`(${index}::integer, ${sourceId}::uuid, ${country}::text, ${courts}::integer)`,
    ),
    sql`, `,
  );
  lap("coverage index builds");
  await database.execute(sql`DELETE FROM case_law_decisions
    WHERE source_id IN (${sources})
      AND id > (${COVERAGE_DECISION_ID_PREFIX} || lpad(to_hex(${rows}::integer), 12, '0'))::uuid`);
  for (const { first, last } of chunks(rows, DECISION_SEED_CHUNK_ROWS)) {
    // db-await-in-loop: bounded seed chunks keep each statement inside the fixture's statement timeout.
    await database.execute(sql`INSERT INTO case_law_decisions
      (id, source_id, country, court, language, case_number, docket_family_key,
        decision_date, created_at, updated_at)
      SELECT (${COVERAGE_DECISION_ID_PREFIX} || lpad(to_hex(i), 12, '0'))::uuid,
        slot.source_id, slot.country,
        'Facet court ' || (1 + (i / ${FACET_SOURCES.length}::integer) % slot.courts),
        'xx', 'fixture/' || i::text, NULL,
        make_date(
          ${COVERAGE_DECISION_FIRST_YEAR}::integer + (i / ${FACET_SOURCES.length}::integer) % ${COVERAGE_DECISION_YEARS}::integer,
          1 + i % 12, 1 + i % 28),
        TIMESTAMPTZ '2024-01-01 00:00:00+00', TIMESTAMPTZ '2024-01-01 00:00:00+00'
      FROM generate_series(${first}::integer, ${last}::integer) i
      JOIN (VALUES ${slots}) AS slot (slot_number, source_id, country, courts)
        ON slot.slot_number = i % ${FACET_SOURCES.length}::integer
      ON CONFLICT (id) DO NOTHING`);
    // db-await-in-loop: projection rows use the same bounded chunks as their decisions.
    await database.execute(sql`INSERT INTO case_law_search_documents
      (decision_id, language, regconfig, searchable_text, tsv)
      SELECT decision.id, 'xx', 'simple', '', to_tsvector('simple', '')
      FROM case_law_decisions decision
      WHERE decision.id BETWEEN
          (${COVERAGE_DECISION_ID_PREFIX} || lpad(to_hex(${first}::integer), 12, '0'))::uuid
        AND (${COVERAGE_DECISION_ID_PREFIX} || lpad(to_hex(${last}::integer), 12, '0'))::uuid
      ON CONFLICT (decision_id) DO NOTHING`);
  }
  lap("other sizes' decisions removed, decisions and search documents written");
  await database.execute(sql`VACUUM (ANALYZE) case_law_decisions`);
  await database.execute(sql`VACUUM (ANALYZE) case_law_search_documents`);
  lap("VACUUM (ANALYZE) of decisions and search documents");
  await foldFixturePopulation(database);
  lap("population fold");
  await database.execute(sql`VACUUM (ANALYZE) case_law_population_counts`);
  await database.execute(sql`VACUUM (ANALYZE) case_law_population_deltas`);
  await database.execute(sql`VACUUM (ANALYZE) case_law_population_projections`);
  lap("VACUUM (ANALYZE) of the population tables");
};

/**
 * The coverage refresh commits its writes, as the measure-in-place adapter
 * requires. The served sources hold their decisions at the scenario's size, as
 * in production. Each measured run starts without refresh state, so every run
 * takes the same path, and the refresh state is put back exactly as found.
 */
export const prepareCoverageRefreshMeasurement = async (
  options: SeedSitemapReadBudgetOptions,
) => {
  const { database } = options;
  await seedCoverageDecisions(options);
  const found = await readCoverageRefreshState(database);
  await replaceCoverageRefreshState(
    database,
    Object.fromEntries(
      COVERAGE_REFRESH_STATE.map(({ table }) => [table, "[]"]),
    ),
  );
  return async () => {
    await replaceCoverageRefreshState(database, found);
  };
};
