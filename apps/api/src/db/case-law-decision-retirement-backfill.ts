/**
 * A decision an alias already named before migration
 * 20261209110213_case_law_decision_retired_at gets its retirement mark: the
 * online repair behind that migration, whose alias triggers mark every alias
 * written after it. The mark is the alias's own registration time, the time
 * the trigger would have written.
 *
 * Only an owed decision is selected (an alias names it and it carries no
 * mark) and only `retired_at` is written, guarded by the owed predicate: a
 * committed batch is never selected again, a re-run changes nothing, and no
 * other part of a decision is touched. The retirement guard admits exactly
 * this write, a missing mark set while an alias names the decision. An alias
 * whose decision is gone is left as it is.
 *
 * The walk is driven from the alias table, in its key order, and reaches
 * each decision by its primary key, so neither a batch nor the completion
 * probe reads the decision table beyond the aliased rows.
 */
import { panic } from "better-result";

import { aliasedDecisionRetirementPickSql } from "@/api/lib/db/aggregate-lock";
import { isRecord } from "@/api/lib/type-guards";

import {
  createPendingRowBackfill,
  type PendingRowBackfillOptions,
} from "./pending-row-backfill";

/** Decisions per batch; the runtime may shrink it under load. */
const BATCH = 500;

/** The migration whose alias triggers the marked rows join. */
const CASE_LAW_DECISION_RETIRED_AT_MIGRATION =
  "20261209110213_case_law_decision_retired_at";

/** A decision owed its mark: an alias names it and it carries none. */
const OWED = `retired_at IS NULL
    AND id IN (SELECT alias.retired_decision_id FROM public.case_law_decision_aliases AS alias)`;

/**
 * One batch. `$1` is the batch size and, after the first batch, `$2` the last
 * id of the previous one.
 */
const batchSql = (form: { after: boolean; skipLocked: boolean }) =>
  `
  WITH picked AS MATERIALIZED (
    ${aliasedDecisionRetirementPickSql(form)}
  ),
  marked AS (
    UPDATE public.case_law_decisions AS decision
       SET retired_at = picked.created_at
      FROM picked
     WHERE decision.id = picked.id
       AND decision.retired_at IS NULL
    RETURNING decision.id
  )
  SELECT (SELECT id::text FROM picked ORDER BY id DESC LIMIT 1) AS last_id,
         (SELECT count(*)::int FROM picked) AS picked,
         (SELECT count(*)::int FROM marked) AS marked`;

const decodeBatch = (
  row: unknown,
): { lastId: string | null; picked: number; marked: number } => {
  if (!isRecord(row)) {
    return panic("Invalid decision retirement batch row");
  }
  const lastId = row["last_id"];
  const picked = row["picked"];
  const marked = row["marked"];
  return (typeof lastId === "string" || lastId === null) &&
    typeof picked === "number" &&
    typeof marked === "number"
    ? { lastId, picked, marked }
    : panic("Invalid decision retirement batch row");
};

export const createCaseLawDecisionRetirementBackfill = ({
  batchSize = BATCH,
  ...options
}: PendingRowBackfillOptions = {}) =>
  createPendingRowBackfill(
    {
      name: "case-law-decision-retirement",
      introducedBy: CASE_LAW_DECISION_RETIRED_AT_MIGRATION,
      tableName: "case_law_decisions",
      pending: OWED,
      reason: "decisions aliased before the retirement mark await it",
      batchSize,
      // The aliases name the rows: each is reached by its primary key. The
      // pass has no watermark, so its owed rows are always `OWED`, which the
      // pick and the probe state in their own terms.
      walk: {
        ownPick: "case-law-decision-retirement",
        pageIndex: "case_law_decisions_pkey",
        firstPage: () =>
          aliasedDecisionRetirementPickSql({ after: false, skipLocked: true }),
        // Unordered, so nothing invites a walk of the key in its order.
        probe: () =>
          `SELECT 1 FROM public.case_law_decisions
            WHERE id = ANY (ARRAY(SELECT alias.retired_decision_id FROM public.case_law_decision_aliases AS alias))
              AND retired_at IS NULL
            LIMIT 1`,
      },
      batch: async ({ tx, size, cursor }) => {
        const run = async (form: { after: boolean; skipLocked: boolean }) =>
          decodeBatch(
            (
              await tx.query(
                batchSql(form),
                form.after ? [size, cursor] : [size],
              )
            ).at(0),
          );
        // Rows writers hold are passed over, so the walk keeps moving.
        const free = await run({ after: cursor !== null, skipLocked: true });
        if (free.picked > 0 && free.lastId !== null) {
          return { cursor: free.lastId, done: false, value: free.marked };
        }
        // The end of a walk that may have passed rows over: start again.
        if (cursor !== null) {
          return { cursor: null, done: false, value: 0 };
        }
        // Only held rows are left: the update waits for them, under the
        // batch's lock timeout. The pass ends only when none is owed.
        const held = await run({ after: false, skipLocked: false });
        return held.picked === 0 || held.lastId === null
          ? { cursor: null, done: true, value: 0 }
          : { cursor: null, done: false, value: held.marked };
      },
    },
    options,
  );

export const CASE_LAW_DECISION_RETIREMENT_BACKFILL =
  createCaseLawDecisionRetirementBackfill();
