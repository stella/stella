import { panic, Result } from "better-result";
import * as v from "valibot";

import { initialBatchState } from "@stll/db-load-gate/health";

import { loadGateHealthConfig } from "../env-online-index";
import { publishedCaseLawDecisionIndexDefinitionPredicateSql } from "../lib/case-law/published-decisions-sql";
import {
  releaseCaseLawBulkLoadFence,
  tryFenceCaseLawBulkLoads,
} from "../lib/db/aggregate-lock";
import type { RequiredMigrationIndex } from "../lib/db/required-migration-index";
import type {
  OnlineMaintenanceUnit,
  OnlineMigrationConnection,
  OnlineMigrationOutcome,
} from "./online-migration-connection";

const NAME = "space-reclaim";
const RETRY_AFTER_MS = 60_000;
/** Free space a rebuild never takes, for every other writer meanwhile. */
const STORAGE_FLOOR_BYTES = 20 * 1024 ** 3;

// The publication gate, as PostgreSQL normalizes it in an index definition,
// from its one owner; the detail half alone guards the court activity index.
const PUBLISHED_PREDICATE =
  publishedCaseLawDecisionIndexDefinitionPredicateSql();
const PUBLISHED_PREFIX = "((redacted_at IS NULL) AND ";
const DETAIL_PREDICATE = PUBLISHED_PREDICATE.startsWith(PUBLISHED_PREFIX)
  ? PUBLISHED_PREDICATE.slice(PUBLISHED_PREFIX.length, -1)
  : panic("The publication gate no longer starts with the redaction check");

/**
 * The indexes this unit rebuilds, in order, as Postgres reports them. Each
 * rebuild runs `REINDEX INDEX CONCURRENTLY`: readers and writers continue, and
 * the rebuilt index takes only the space its live entries need. The order puts
 * the largest expected gains first, so a run cut short has done the most good.
 */
export const SPACE_RECLAIM_INDEXES: readonly RequiredMigrationIndex[] = [
  {
    name: "corpus_index_projection_intents_identity_uidx",
    tableName: "corpus_index_projection_intents",
    isUnique: true,
    definitionBody:
      "ON public.corpus_index_projection_intents USING btree (id, family, generation, entity_id, epoch, fingerprint, index_id)",
  },
  {
    name: "corpus_index_projection_intents_entity_idx",
    tableName: "corpus_index_projection_intents",
    isUnique: false,
    definitionBody:
      "ON public.corpus_index_projection_intents USING btree (family, generation, entity_id, created_at)",
  },
  {
    name: "case_law_provision_citations_eli_idx",
    tableName: "case_law_provision_citations",
    isUnique: false,
    definitionBody:
      "ON public.case_law_provision_citations USING btree (jurisdiction, work_eli, COALESCE(decision_date, '0001-01-01'::date) DESC, decision_id DESC, span_start DESC, anchor DESC) WHERE (work_eli IS NOT NULL)",
  },
  {
    name: "case_law_decisions_search_candidate_published_idx",
    tableName: "case_law_decisions",
    isUnique: false,
    definitionBody: `ON public.case_law_decisions USING btree (id, country, source_id, court, decision_date, decision_type, language, citation_authority, language_group_key) WHERE ${PUBLISHED_PREDICATE}`,
  },
  {
    name: "case_law_provision_citations_work_idx",
    tableName: "case_law_provision_citations",
    isUnique: false,
    definitionBody:
      "ON public.case_law_provision_citations USING btree (jurisdiction, work_identifier, COALESCE(decision_date, '0001-01-01'::date) DESC, decision_id DESC, span_start DESC, anchor DESC)",
  },
  {
    name: "case_law_statute_citation_memberships_pkey",
    tableName: "case_law_statute_citation_memberships",
    isUnique: true,
    definitionBody:
      "ON public.case_law_statute_citation_memberships USING btree (decision_id, jurisdiction, work_eli, target_type, anchor)",
  },
  {
    name: "corpus_index_projection_intents_pkey",
    tableName: "corpus_index_projection_intents",
    isUnique: true,
    definitionBody:
      "ON public.corpus_index_projection_intents USING btree (id)",
  },
  {
    name: "case_law_provision_citations_decision_span_idx",
    tableName: "case_law_provision_citations",
    isUnique: true,
    definitionBody:
      "ON public.case_law_provision_citations USING btree (decision_id, span_start, anchor)",
  },
  {
    name: "corpus_index_projection_states_pending_route_idx",
    tableName: "corpus_index_projection_states",
    isUnique: false,
    definitionBody:
      "ON public.corpus_index_projection_states USING btree (family, generation, desired_index_id, COALESCE(retry_not_before, updated_at), entity_id) WHERE ((work_status = 'repair_scheduled'::text) OR ((work_status = ANY (ARRAY['eligible'::text, 'retry_scheduled'::text])) AND ((applied_action IS NULL) OR (applied_action IS DISTINCT FROM desired_action) OR (applied_epoch IS DISTINCT FROM desired_epoch) OR ((applied_fingerprint)::text IS DISTINCT FROM (desired_fingerprint)::text) OR ((applied_index_id)::text IS DISTINCT FROM (desired_index_id)::text))))",
  },
  {
    name: "case_law_decisions_country_court_updated_idx",
    tableName: "case_law_decisions",
    isUnique: false,
    definitionBody:
      "ON public.case_law_decisions USING btree (country, court, updated_at DESC, created_at)",
  },
  {
    name: "corpus_index_projection_states_pending_idx",
    tableName: "corpus_index_projection_states",
    isUnique: false,
    definitionBody:
      "ON public.corpus_index_projection_states USING btree (family, generation, COALESCE(retry_not_before, updated_at), entity_id) WHERE ((work_status = 'repair_scheduled'::text) OR ((work_status = ANY (ARRAY['eligible'::text, 'retry_scheduled'::text])) AND ((applied_action IS NULL) OR (applied_action IS DISTINCT FROM desired_action) OR (applied_epoch IS DISTINCT FROM desired_epoch) OR ((applied_fingerprint)::text IS DISTINCT FROM (desired_fingerprint)::text) OR ((applied_index_id)::text IS DISTINCT FROM (desired_index_id)::text))))",
  },
  {
    name: "case_law_decisions_court_activity_idx",
    tableName: "case_law_decisions",
    isUnique: false,
    definitionBody: `ON public.case_law_decisions USING btree (country, court, updated_at DESC, created_at) WHERE ${DETAIL_PREDICATE}`,
  },
  {
    name: "corpus_index_projection_states_append_route_idx",
    tableName: "corpus_index_projection_states",
    isUnique: false,
    definitionBody:
      "ON public.corpus_index_projection_states USING btree (family, generation, desired_index_id, COALESCE(retry_not_before, updated_at), entity_id) WHERE (((work_status = 'repair_scheduled'::text) OR ((work_status = ANY (ARRAY['eligible'::text, 'retry_scheduled'::text])) AND ((applied_action IS NULL) OR (applied_action IS DISTINCT FROM desired_action) OR (applied_epoch IS DISTINCT FROM desired_epoch) OR ((applied_fingerprint)::text IS DISTINCT FROM (desired_fingerprint)::text) OR ((applied_index_id)::text IS DISTINCT FROM (desired_index_id)::text)))) AND ((applied_revision IS NULL) OR applied_revision_settled))",
  },
  {
    name: "corpus_index_projection_states_pkey",
    tableName: "corpus_index_projection_states",
    isUnique: true,
    definitionBody:
      "ON public.corpus_index_projection_states USING btree (family, generation, entity_id)",
  },
  {
    name: "corpus_index_projection_states_applied_census_idx",
    tableName: "corpus_index_projection_states",
    isUnique: false,
    definitionBody:
      "ON public.corpus_index_projection_states USING btree (family, generation, applied_index_id, entity_id) WHERE ((applied_action = 'upsert'::text) AND (applied_revision IS NOT NULL))",
  },
  {
    name: "corpus_index_projection_intents_append_epoch_uidx",
    tableName: "corpus_index_projection_intents",
    isUnique: true,
    definitionBody:
      "ON public.corpus_index_projection_intents USING btree (family, generation, entity_id, epoch) WHERE (status = ANY (ARRAY['reserved'::text, 'append_started'::text, 'append_committed'::text, 'applied'::text]))",
  },
  {
    name: "case_law_provision_citations_pkey",
    tableName: "case_law_provision_citations",
    isUnique: true,
    definitionBody: "ON public.case_law_provision_citations USING btree (id)",
  },
  {
    name: "corpus_index_projection_intents_outstanding_idx",
    tableName: "corpus_index_projection_intents",
    isUnique: false,
    definitionBody:
      "ON public.corpus_index_projection_intents USING btree (family, generation, entity_id, epoch) WHERE (status <> ALL (ARRAY['settled'::text, 'cancelled'::text]))",
  },
  {
    name: "case_law_decisions_updated_id_idx",
    tableName: "case_law_decisions",
    isUnique: false,
    definitionBody:
      "ON public.case_law_decisions USING btree (updated_at DESC, id DESC)",
  },
  {
    name: "case_law_decisions_country_updated_idx",
    tableName: "case_law_decisions",
    isUnique: false,
    definitionBody:
      "ON public.case_law_decisions USING btree (country, updated_at DESC, id DESC)",
  },
  {
    name: "case_law_citations_citing_page_idx",
    tableName: "case_law_citations",
    isUnique: false,
    definitionBody:
      "ON public.case_law_citations USING btree (citing_decision_id, id)",
  },
  {
    name: "case_law_population_projection_activity_idx",
    tableName: "case_law_population_projections",
    isUnique: false,
    definitionBody:
      "ON public.case_law_population_projections USING btree (country, court, updated_at DESC, source_id, created_at) WHERE (publication = 'published'::text)",
  },
  {
    name: "corpus_index_projection_states_replacement_route_idx",
    tableName: "corpus_index_projection_states",
    isUnique: false,
    definitionBody:
      "ON public.corpus_index_projection_states USING btree (family, generation, desired_index_id, updated_at, entity_id) WHERE ((desired_action = 'upsert'::text) AND (applied_action = 'upsert'::text) AND (applied_revision IS NOT NULL) AND (applied_index_id IS NOT NULL) AND (desired_epoch > applied_epoch))",
  },
  {
    name: "case_law_citations_pkey",
    tableName: "case_law_citations",
    isUnique: true,
    definitionBody: "ON public.case_law_citations USING btree (id)",
  },
  {
    name: "case_law_decision_identifiers_pk",
    tableName: "case_law_decision_identifiers",
    isUnique: true,
    definitionBody:
      "ON public.case_law_decision_identifiers USING btree (decision_id, type, normalized_value)",
  },
  {
    name: "case_law_decisions_sitemap_month_published_idx",
    tableName: "case_law_decisions",
    isUnique: false,
    definitionBody: `ON public.case_law_decisions USING btree (country, decision_date, source_id, updated_at, id, language_group_key, language) WHERE ${PUBLISHED_PREDICATE}`,
  },
  {
    name: "case_law_provision_citations_eli_citing_idx",
    tableName: "case_law_provision_citations",
    isUnique: false,
    definitionBody:
      'ON public.case_law_provision_citations USING btree (jurisdiction, work_eli, anchor COLLATE "C", decision_date, decision_id, span_start) WHERE (work_eli IS NOT NULL)',
  },
  {
    name: "case_law_decisions_country_authority_published_idx",
    tableName: "case_law_decisions",
    isUnique: false,
    definitionBody: `ON public.case_law_decisions USING btree (country, citation_authority DESC, id DESC) WHERE ${PUBLISHED_PREDICATE}`,
  },
  {
    name: "case_law_decisions_sitemap_shard_published_idx",
    tableName: "case_law_decisions",
    isUnique: false,
    definitionBody: `ON public.case_law_decisions USING btree (country, decision_date, source_id, updated_at, id) WHERE ${PUBLISHED_PREDICATE}`,
  },
];

const count = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const indexReceiptSchema = v.object({
  initialOid: count,
  beforeBytes: count,
  afterBytes: v.nullable(count),
});
const receiptSchema = v.object({
  version: v.literal(1),
  indexes: v.record(v.string(), indexReceiptSchema),
});
type Receipt = v.InferOutput<typeof receiptSchema>;
type IndexReceipt = v.InferOutput<typeof indexReceiptSchema>;

const indexStateSchema = v.object({ oid: count, bytes: count });

const readIndex = async (
  connection: Pick<OnlineMigrationConnection, "query">,
  target: RequiredMigrationIndex,
) => {
  const row = (
    await connection.query(
      `SELECT i.indexrelid::bigint::float8 AS oid,
              pg_relation_size(i.indexrelid)::float8 AS bytes
         FROM pg_catalog.pg_index AS i
        WHERE i.indexrelid = to_regclass('public.' || quote_ident($1))
          AND i.indrelid = to_regclass('public.' || quote_ident($2))
          AND i.indisvalid AND i.indisready AND i.indislive`,
      [target.name, target.tableName],
    )
  ).at(0);
  if (row === undefined) {
    return panic(`Space reclaim requires a usable index ${target.name}`);
  }
  return v.parse(indexStateSchema, row);
};

// What one rebuilt index's entries need: per entry, the index tuple header and
// the columns' average stored widths, each aligned to 8 bytes, plus a line
// pointer; per leaf page, the page less its header and the btree special
// space, filled to the index's fillfactor (90 unless set). The widths count
// every column as present: a partial index may hold only the table's non-null
// values, so the table's null fraction would undercount it. A column without
// statistics, an index whose entry count reads zero or unknown, or a table
// with substantial unanalyzed inserts since the last vacuum leaves no
// estimate, and the index's current size stands in.
const REBUILT_ESTIMATE_SQL = `
WITH target AS (
  SELECT i.indexrelid, i.indrelid, i.indnatts, i.indkey,
         c.reltuples::float8 AS tuples,
         coalesce(st.n_ins_since_vacuum, 0)::float8 AS inserted_since_vacuum,
         coalesce(st.n_mod_since_analyze, 0)::float8 AS modified_since_analyze,
         current_setting('block_size')::float8 AS block_size,
         coalesce(substring(array_to_string(c.reloptions, ' ') FROM 'fillfactor=([0-9]+)')::float8, 90) AS fillfactor
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
    LEFT JOIN pg_catalog.pg_stat_all_tables st ON st.relid = i.indrelid
   WHERE i.indexrelid = to_regclass('public.' || quote_ident($1))
), columns AS (
  SELECT k.position,
         CASE WHEN t.indkey[k.position - 1] = 0 THEN ic.relname ELSE tc.relname END AS stats_relation,
         coalesce(ta.attname, ia.attname) AS attname
    FROM target t
    CROSS JOIN generate_series(1, t.indnatts) AS k(position)
    JOIN pg_catalog.pg_class ic ON ic.oid = t.indexrelid
    JOIN pg_catalog.pg_class tc ON tc.oid = t.indrelid
    LEFT JOIN pg_catalog.pg_attribute ta
      ON t.indkey[k.position - 1] <> 0 AND ta.attrelid = t.indrelid AND ta.attnum = t.indkey[k.position - 1]
    LEFT JOIN pg_catalog.pg_attribute ia
      ON t.indkey[k.position - 1] = 0 AND ia.attrelid = t.indexrelid AND ia.attnum = k.position
)
SELECT t.tuples, t.block_size, t.fillfactor,
       sum(s.avg_width)::float8 AS data_width,
       coalesce(max(s.null_frac), 0) > 0 AS has_nulls,
       count(s.avg_width) = count(*)
         AND t.tuples > 0
         AND least(t.inserted_since_vacuum, t.modified_since_analyze) <= t.tuples * 0.1 AS complete
  FROM target t
  CROSS JOIN columns col
  LEFT JOIN pg_catalog.pg_stats s
    ON s.schemaname = 'public' AND s.tablename = col.stats_relation AND s.attname = col.attname
 GROUP BY t.tuples, t.inserted_since_vacuum, t.modified_since_analyze, t.block_size, t.fillfactor`;

const estimateRowSchema = v.object({
  tuples: v.number(),
  block_size: v.number(),
  fillfactor: v.number(),
  data_width: v.nullable(v.number()),
  has_nulls: v.boolean(),
  complete: v.boolean(),
});

const alignUp = (bytes: number) => Math.ceil(bytes / 8) * 8;

/** The bytes a freshly built btree takes for these entries, or null without statistics. */
export const estimateRebuiltIndexBytes = ({
  tuples,
  blockSize,
  fillfactor,
  dataWidth,
  hasNulls,
}: {
  tuples: number;
  blockSize: number;
  fillfactor: number;
  dataWidth: number;
  hasNulls: boolean;
}): number => {
  // IndexTupleData is 8 bytes; a null bitmap adds 4 before alignment.
  const entryBytes = alignUp(hasNulls ? 12 : 8) + alignUp(dataWidth) + 4;
  const usableBytes = ((blockSize - 40) * fillfactor) / 100;
  const perPage = Math.max(1, Math.floor(usableBytes / entryBytes));
  // The metapage, then the leaf pages; inner pages stay well under one percent.
  return (1 + Math.ceil(tuples / perPage)) * blockSize;
};

/** The bytes the index takes once rebuilt, or null without usable statistics. */
export const readRebuiltEstimate = async (
  connection: Pick<OnlineMigrationConnection, "query">,
  target: RequiredMigrationIndex,
): Promise<number | null> => {
  const row = (await connection.query(REBUILT_ESTIMATE_SQL, [target.name])).at(
    0,
  );
  if (row === undefined) {
    return null;
  }
  const estimate = v.parse(estimateRowSchema, row);
  return estimate.complete && estimate.data_width !== null
    ? estimateRebuiltIndexBytes({
        tuples: estimate.tuples,
        blockSize: estimate.block_size,
        fillfactor: estimate.fillfactor,
        dataWidth: estimate.data_width,
        hasNulls: estimate.has_nulls,
      })
    : null;
};

const readWalReserveBytes = async (
  connection: Pick<OnlineMigrationConnection, "query">,
) => {
  const row = (
    await connection.query(
      "SELECT pg_size_bytes(current_setting('max_wal_size'))::float8 AS bytes",
    )
  ).at(0);
  return v.parse(v.object({ bytes: count }), row).bytes;
};

/**
 * The free space one rebuild needs before it starts: the new index and its
 * sort's spill files, which take about as much again until the build ends,
 * the WAL the build may hold before a checkpoint recycles it, and the floor
 * every other writer keeps. Without statistics the index's current size
 * stands in for its rebuilt size.
 */
export const requiredFreeBytes = ({
  rebuiltBytes,
  walReserveBytes,
}: {
  rebuiltBytes: number;
  walReserveBytes: number;
}) => 2 * rebuiltBytes + walReserveBytes + STORAGE_FLOOR_BYTES;

const readReceipt = async (
  connection: Pick<OnlineMigrationConnection, "query">,
): Promise<Receipt | undefined> => {
  const row = (
    await connection.query(
      "SELECT cursor AS receipt_cursor FROM public.database_backfill_states WHERE name = $1",
      [NAME],
    )
  ).at(0);
  if (row === undefined) {
    return undefined;
  }
  const { receipt_cursor: receiptCursor } = v.parse(
    v.object({ receipt_cursor: v.string() }),
    row,
  );
  const value: unknown = JSON.parse(receiptCursor);
  return v.parse(receiptSchema, value);
};

const saveReceipt = async (
  connection: OnlineMigrationConnection,
  receipt: Receipt,
) => {
  await connection.execute(
    `INSERT INTO public.database_backfill_states (name, cursor, batch)
     VALUES ($1, $2, $3::text::jsonb)
     ON CONFLICT (name) DO UPDATE SET cursor = excluded.cursor, updated_at = now()`,
    [
      NAME,
      JSON.stringify(receipt),
      JSON.stringify(initialBatchState(loadGateHealthConfig())),
    ],
  );
};

const defer = (step: string, reason: string): OnlineMigrationOutcome => ({
  type: "deferred",
  step,
  reason,
  retryAfterMs: RETRY_AFTER_MS,
});

const emit = (fields: Record<string, unknown>) => {
  process.stdout.write(`${JSON.stringify(fields)}\n`);
};

/**
 * Rebuilds each declared index once, from the identity it had when this unit
 * first saw it. A rerun skips an index rebuilt since, drops the leftovers of
 * an interrupted rebuild before building that index again, and stays away
 * from a running bulk load. The shared gate admits every rebuild and watches
 * it while it runs.
 */
export const SPACE_RECLAIM_MAINTENANCE: OnlineMaintenanceUnit = {
  name: NAME,
  introducedBy: {
    type: "code",
    owner: "src/db/space-reclaim-maintenance.ts",
  },
  // A large table's rebuild outlasts any wall-clock budget, and waits for its
  // writers' open transactions rather than failing on them.
  rebuildBudget: "unbounded",
  readCompletion: async (connection) => {
    const receipt = await readReceipt(connection);
    return SPACE_RECLAIM_INDEXES.every(
      ({ name }) => (receipt?.indexes[name]?.afterBytes ?? null) !== null,
    )
      ? { type: "complete" }
      : { type: "incomplete", reason: "Space reclaim is unfinished" };
  },
  repair: async (
    connection,
    { reindex, hasIndexArtifacts, markStep, markCompleted, readFreeStorage },
  ) => {
    markStep("baseline");
    const previous = await readReceipt(connection);
    const receipt: Receipt = {
      version: 1,
      indexes: { ...previous?.indexes },
    };
    for (const target of SPACE_RECLAIM_INDEXES) {
      if (receipt.indexes[target.name] === undefined) {
        // One catalog read per declared index, once per database.
        const current = await readIndex(connection, target);
        receipt.indexes[target.name] = {
          initialOid: current.oid,
          beforeBytes: current.bytes,
          afterBytes: null,
        };
      }
    }
    await saveReceipt(connection, receipt);
    markCompleted("baseline");
    const reclaim = async (
      target: RequiredMigrationIndex,
      state: IndexReceipt,
    ): Promise<OnlineMigrationOutcome> => {
      markStep(target.name);
      if (await hasIndexArtifacts(target)) {
        const cleaned = await reindex(target, false);
        if (cleaned.type === "deferred") {
          return cleaned;
        }
        markCompleted(`${target.name}:leftovers-dropped`);
      }
      const current = await readIndex(connection, target);
      if (current.oid === state.initialOid) {
        markStep("free-storage");
        const rebuiltBytes =
          (await readRebuiltEstimate(connection, target)) ?? current.bytes;
        const requiredBytes = requiredFreeBytes({
          rebuiltBytes,
          walReserveBytes: await readWalReserveBytes(connection),
        });
        const storage = await readFreeStorage();
        if (
          storage.type === "unavailable" ||
          storage.freeBytes < requiredBytes
        ) {
          emit({
            event: "online.maintenance_storage_deferred",
            index: target.name,
            storage,
            requiredBytes,
          });
          return defer(
            "free-storage",
            storage.type === "unavailable"
              ? storage.reason
              : "insufficient-storage",
          );
        }
        markStep(target.name);
        const outcome = await reindex(target, true);
        if (outcome.type === "deferred") {
          return outcome;
        }
      }
      markStep("verify");
      const rebuilt = await readIndex(connection, target);
      if (
        rebuilt.oid === state.initialOid ||
        (await hasIndexArtifacts(target))
      ) {
        return panic(`Concurrent rebuild of ${target.name} did not verify`);
      }
      receipt.indexes[target.name] = { ...state, afterBytes: rebuilt.bytes };
      await saveReceipt(connection, receipt);
      emit({
        event: "online.maintenance_index",
        name: target.name,
        beforeBytes: state.beforeBytes,
        afterBytes: rebuilt.bytes,
      });
      markCompleted(target.name);
      return { type: "complete" };
    };
    for (const target of SPACE_RECLAIM_INDEXES) {
      const state =
        receipt.indexes[target.name] ?? panic("Missing index receipt");
      if (state.afterBytes !== null) {
        continue;
      }
      markStep("loader-idle");
      // Rebuilds run one at a time, each admitted by the shared gate and each
      // fenced off from bulk loads: none runs now, and none starts until the
      // rebuild is recorded.
      if (!(await tryFenceCaseLawBulkLoads(connection))) {
        return defer("loader-idle", "bulk-load-running");
      }
      const reclaimed = await Result.tryPromise({
        try: async () => await reclaim(target, state),
        catch: (cause: unknown) => cause,
      });
      if (reclaimed.isErr()) {
        // The session may be gone (the gate ends a stalled one), and its end
        // released the fence; the failure that ended it is what to report.
        const released = await Result.tryPromise(
          async () => await releaseCaseLawBulkLoadFence(connection),
        );
        if (released.isErr()) {
          emit({
            event: "online.maintenance_fence_release_skipped",
            index: target.name,
            reason: released.error.message,
          });
        }
        throw reclaimed.error;
      }
      // On a live session a fence that will not release must not leak into
      // the next rebuild.
      await releaseCaseLawBulkLoadFence(connection);
      const outcome = reclaimed.value;
      if (outcome.type === "deferred") {
        return outcome;
      }
    }
    return { type: "complete" };
  },
};
