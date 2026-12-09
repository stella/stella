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
 * Only an owed row is written and only that key is added, guarded by the
 * owed predicate: a committed batch is never written again, a re-run
 * changes nothing, and no other part of a decision is touched. The pass
 * walks the source's decisions in id order, one window at a time
 * (`PendingRowPick`). Once a pass completes, only rows whose content changed
 * since are probed (`content_changed_at`, stamped by the content trigger on
 * every insert and metadata write), through the source's content-changed
 * index.
 */
import { DECISION_INSTANCE_METADATA_KEY } from "@stll/api-contract/decision-instance";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";

import { czUohsStatedInstanceSql } from "@/api/handlers/case-law/ingestion/adapters/cz-uohs-instance";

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

/** The ÚOHS source's id; its adapter key is unique, so one row at most. */
const UOHS_SOURCE = `SELECT source.id FROM public.case_law_sources AS source
       WHERE source.adapter_key = '${ADAPTER_KEYS.CZ_UOHS}'`;

/**
 * A decision owed its instance: from the ÚOHS source, stored from the
 * listing alone, its record stating one instance, and no instance written.
 * The source is read as a set, as the pick reads it: a probe ordered by
 * `(source_id, id)` is then served by the source's page index alone.
 */
const OWED = `source_id = ANY (ARRAY(${UOHS_SOURCE}))
    AND jsonb_extract_path_text(metadata, '_stellaPartialObservation', 'isListingOnly') = 'true'
    AND NOT (metadata ? '${DECISION_INSTANCE_METADATA_KEY}')
    AND ${STATED_INSTANCE} IS NOT NULL`;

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
        pick: {
          kind: "window",
          pageIndex: "case_law_decisions_source_id_page_idx",
          prefix: { column: "source_id", query: UOHS_SOURCE },
        },
        set: `metadata = jsonb_set(
             metadata,
             '{${DECISION_INSTANCE_METADATA_KEY}}',
             to_jsonb(${STATED_INSTANCE}))`,
        probe: (owed) =>
          `SELECT 1 FROM public.case_law_decisions WHERE ${owed} ORDER BY source_id, id LIMIT 1`,
      },
      watermark: {
        changedSince: (at) =>
          // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- `at` is a timestamptz literal printed by the database to its microseconds, compared in the database; no JS Date is involved.
          `content_changed_at >= ${at}`,
      },
    },
    options,
  );

export const CASE_LAW_UOHS_INSTANCE_BACKFILL =
  createCaseLawUohsInstanceBackfill();
