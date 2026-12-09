/**
 * ÚOHS decisions stored from the listing alone, before the instance was
 * typed, get the instance their stored record states: the online repair
 * behind migration 20261208234305_case_law_court_weight_instance, whose
 * instance-keyed court rows rank them. A replay of the source types every
 * decision it rebuilds; it does not rebuild a listing-only one, whose
 * documents were never stored, so this repair types those from the record's
 * own stored instance entries.
 *
 * The instance is read in SQL from the adapter's code list
 * (`czUohsStatedInstanceSql`), the same entries and the same rule the adapter
 * applies at ingestion (`czUohsInstanceOf`), and written under the
 * pipeline-owned key the adapter writes. A row whose entries state no
 * instance is not owed and stays as stored.
 *
 * Only an owed row is selected and only that key is added, guarded by the
 * owed predicate: a committed batch is never selected again, a re-run
 * changes nothing, and no other part of a decision is touched. The owed rows
 * are the checkpoint, walked in id order. Once a pass completes, only rows
 * whose content changed since are probed (`content_changed_at`, stamped by
 * the content trigger on every insert and metadata write), through the
 * source's content-changed index.
 */
import { panic } from "better-result";

import { DECISION_INSTANCE_METADATA_KEY } from "@stll/api-contract/decision-instance";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";

import { czUohsStatedInstanceSql } from "@/api/handlers/case-law/ingestion/adapters/cz-uohs-instance";
import { pendingRowRepairPickSql } from "@/api/lib/db/aggregate-lock";
import { isRecord } from "@/api/lib/type-guards";

import {
  createPendingRowBackfill,
  type PendingRowBackfillOptions,
} from "./pending-row-backfill";

/** Decisions per batch; the runtime may shrink it under load. */
const BATCH = 500;

/** The migration whose instance-keyed court rows the typed rows serve. */
const CASE_LAW_UOHS_INSTANCE_MIGRATION =
  "20261208234305_case_law_court_weight_instance";

const STATED_INSTANCE = czUohsStatedInstanceSql("metadata");

/**
 * A decision owed its instance: from the ÚOHS source, stored from the
 * listing alone, its record stating one instance, and no instance written.
 * The source is read as a set (its adapter key is unique, so one id): a page
 * ordered by `(source_id, id)` is then served by the source's page index
 * alone, where an equality would let the planner drop `source_id` from the
 * order and walk the whole primary key.
 */
const OWED = `source_id = ANY (ARRAY(
      SELECT source.id FROM public.case_law_sources AS source
       WHERE source.adapter_key = '${ADAPTER_KEYS.CZ_UOHS}'))
    AND jsonb_extract_path_text(metadata, '_stellaPartialObservation', 'isListingOnly') = 'true'
    AND NOT (metadata ? '${DECISION_INSTANCE_METADATA_KEY}')
    AND ${STATED_INSTANCE} IS NOT NULL`;

const RELATION = "public.case_law_decisions";

/**
 * One batch. `$1` is the batch size and, after the first batch, `$2` the last
 * id of the previous one; `owed` is the pass's predicate. With `skipLocked`,
 * a row a writer holds is passed over (`pendingRowRepairPickSql`), and the
 * pass comes back for it; without it, the update waits for that row.
 */
/**
 * One page of owed decisions: the source's `(source_id, id)` range in that
 * order, so the source's page index alone serves it however few rows are
 * owed. With `skipLocked`, a row a writer holds is passed over.
 */
const pageSql = (
  owed: string,
  { after, skipLocked }: { after: boolean; skipLocked: boolean },
) =>
  skipLocked
    ? pendingRowRepairPickSql({
        relation: RELATION,
        pending: owed,
        after,
        leading: ["source_id"],
      })
    : `SELECT id
      FROM ${RELATION}
     WHERE ${owed}${after ? "\n       AND id > $2::uuid" : ""}
     ORDER BY source_id, id
     LIMIT $1`;

const batchSql = (
  owed: string,
  form: { after: boolean; skipLocked: boolean },
) =>
  // sql-perf-allow: bounded by the batch's page over the source's (source_id, id) page index (LIMIT $1) before the counts over it
  `
  WITH picked AS MATERIALIZED (
    ${pageSql(owed, form)}
  ),
  typed AS (
    UPDATE ${RELATION} AS decision
       SET metadata = jsonb_set(
             metadata,
             '{${DECISION_INSTANCE_METADATA_KEY}}',
             to_jsonb(${STATED_INSTANCE}))
      FROM picked
     WHERE decision.id = picked.id
       AND ${OWED}
    RETURNING decision.id
  )
  SELECT (SELECT id::text FROM picked ORDER BY id DESC LIMIT 1) AS last_id,
         (SELECT count(*)::int FROM picked) AS picked,
         (SELECT count(*)::int FROM typed) AS typed`;

const decodeBatch = (
  row: unknown,
): { lastId: string | null; picked: number; typed: number } => {
  if (!isRecord(row)) {
    return panic("Invalid ÚOHS instance batch row");
  }
  const lastId = row["last_id"];
  const picked = row["picked"];
  const typed = row["typed"];
  return (typeof lastId === "string" || lastId === null) &&
    typeof picked === "number" &&
    typeof typed === "number"
    ? { lastId, picked, typed }
    : panic("Invalid ÚOHS instance batch row");
};

export const createCaseLawUohsInstanceBackfill = ({
  batchSize = BATCH,
  ...options
}: PendingRowBackfillOptions = {}) =>
  createPendingRowBackfill(
    {
      name: "case-law-uohs-instance",
      introducedBy: CASE_LAW_UOHS_INSTANCE_MIGRATION,
      tableName: "case_law_decisions",
      pending: OWED,
      reason:
        "listing-only ÚOHS decisions stored before the typed instance await it",
      batchSize,
      walk: {
        pageIndex: "case_law_decisions_source_id_page_idx",
        firstPage: (owed) => pageSql(owed, { after: false, skipLocked: true }),
        probe: (owed) =>
          `SELECT 1 FROM ${RELATION} WHERE ${owed} ORDER BY source_id, id LIMIT 1`,
      },
      watermark: {
        changedSince: (at) =>
          // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- `at` is a timestamptz literal printed by the database to its microseconds, compared in the database; no JS Date is involved.
          `content_changed_at >= ${at}`,
      },
      batch: async ({ tx, size, cursor, owed }) => {
        const run = async (form: { after: boolean; skipLocked: boolean }) =>
          decodeBatch(
            (
              await tx.query(
                batchSql(owed, form),
                form.after ? [size, cursor] : [size],
              )
            ).at(0),
          );
        // Rows writers hold are passed over, so the walk keeps moving.
        const free = await run({ after: cursor !== null, skipLocked: true });
        if (free.picked > 0 && free.lastId !== null) {
          return { cursor: free.lastId, done: false, value: free.typed };
        }
        // The end of a walk that may have passed rows over: start again.
        if (cursor !== null) {
          return { cursor: null, done: false, value: 0 };
        }
        // Only held rows are left: the update waits for them, under the
        // batch's lock timeout. The pass ends only when none is owed, so the
        // watermark it records never hides a row it passed over.
        const held = await run({ after: false, skipLocked: false });
        return held.picked === 0 || held.lastId === null
          ? { cursor: null, done: true, value: 0 }
          : { cursor: null, done: false, value: held.typed };
      },
    },
    options,
  );

export const CASE_LAW_UOHS_INSTANCE_BACKFILL =
  createCaseLawUohsInstanceBackfill();
