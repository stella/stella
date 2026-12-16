/**
 * Decisions absorbed before `20261216130213_case_law_absorbed_counts` leave
 * the pending-text population bucket: the online repair behind that
 * migration's absorbed counts. From that migration on, the bucket function
 * counts no absorbed row as awaiting text, but a projection is written only
 * when its decision is written, so a row absorbed before it keeps the bucket
 * of its earlier projection until this repair writes it again.
 *
 * A row is owed while it carries the absorption record and its stored
 * projection still holds the pending-text bucket. The repair writes such a
 * row's metadata with its own value: no stored decision value changes (the
 * content stamp compares by value, so `content_changed_at` is kept too), and
 * the population trigger (`project_case_law_population_decision`) projects
 * the row with the current bucket function, after which it is owed no
 * longer. A re-run finds nothing owed and writes nothing.
 *
 * The pass reads the absorbed rows alone, through their partial index in its
 * own order: the decision a row went into, then the row's id, one window at
 * a time (`PendingRowPick`). The projection is not part of the index, so each
 * window states which of its rows are owed. A row a writer holds is passed
 * over and taken again once the pass reaches the end.
 * Once the migration is applied, no write can leave a row owed, since every
 * projection from then on uses the current function; so once a pass
 * completes, only rows whose content changed since are probed
 * (`CASE_LAW_DECISION_CONTENT_WATERMARK`).
 */
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import type { CASE_LAW_POPULATION_KINDS } from "@/api/db/schema";
import { decisionAbsorbedIntoSql } from "@/api/lib/case-law/decision-absorption";

import {
  CASE_LAW_DECISION_CONTENT_WATERMARK,
  createPendingRowBackfill,
  type PendingRowBackfillOptions,
} from "./pending-row-backfill";

/** Decisions per window; the runtime may shrink it under load, never grow it. */
const BATCH = 500;

const PENDING_TEXT =
  "pending-text" satisfies (typeof CASE_LAW_POPULATION_KINDS)[number];

/** The decision a row went into; the index holds the rows that have one. */
const ABSORBED_INTO = new PgDialect().sqlToQuery(
  decisionAbsorbedIntoSql(sql.raw("metadata")),
).sql;

/**
 * The row's projection still awaits its text. `id` is the decision's own:
 * the projection has no such column.
 */
const PROJECTION_PENDING_TEXT = `EXISTS (
      SELECT 1 FROM public.case_law_population_projections AS projection
       WHERE projection.decision_id = id
         AND projection.buckets @> jsonb_build_array(jsonb_build_object('kind', '${PENDING_TEXT}')))`;

export const createCaseLawAbsorbedCountsRepair = ({
  batchSize = BATCH,
  ...options
}: PendingRowBackfillOptions = {}) =>
  createPendingRowBackfill(
    {
      name: "case-law-absorbed-counts",
      introducedBy: "20261216130214_decision_absorption_one_hop",
      tableName: "case_law_decisions",
      reason:
        "decisions absorbed before the absorbed counts await their projection",
      batchSize,
      walk: {
        pick: {
          kind: "pendingIndex",
          pageIndex: "case_law_decisions_absorbed_into_idx",
          indexed: `${ABSORBED_INTO} IS NOT NULL`,
          extra: PROJECTION_PENDING_TEXT,
          key: ABSORBED_INTO,
        },
        set: "metadata = walked.metadata",
        probe: (owed) =>
          `SELECT 1 FROM public.case_law_decisions WHERE ${owed} ORDER BY ${ABSORBED_INTO}, id LIMIT 1`,
      },
      watermark: CASE_LAW_DECISION_CONTENT_WATERMARK,
    },
    options,
  );

export const CASE_LAW_ABSORBED_COUNTS_REPAIR =
  createCaseLawAbsorbedCountsRepair();
