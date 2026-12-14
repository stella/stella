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

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { Temporal } from "@stll/time";

import {
  aliasedDecisionRetirementLockSql,
  aliasedDecisionRetirementPageSql,
  aliasedDecisionRetirementPickSql,
} from "@/api/lib/db/aggregate-lock/pending-row-locks";
import { isRecord } from "@/api/lib/type-guards";

import {
  createPendingRowBackfill,
  type PendingRowBackfillOptions,
  type PendingRowBatch,
} from "./pending-row-backfill";

/** Decisions per batch; the runtime may shrink it under load. */
const BATCH = 500;

/** The cursor's mark for a lap that has marked no decision yet. */
const IDLE_LAP = "idle:";

/** The cursor's mark for a wait on held rows, before the lap's end time. */
const WAIT = "wait:";

/** How long after an idle lap's end a resumed wait waits again. */
const RESCAN_AFTER_MS = 30_000;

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
  WITH chosen AS MATERIALIZED (
    ${aliasedDecisionRetirementPageSql(form)}
  ),
  picked AS MATERIALIZED (
    ${aliasedDecisionRetirementLockSql(form)}
  ),
  marked AS (
    UPDATE public.case_law_decisions AS decision
       SET retired_at = picked.created_at
      FROM picked
     WHERE decision.id = picked.id
       AND decision.retired_at IS NULL
    RETURNING decision.id
  )
  SELECT (SELECT id::text FROM chosen ORDER BY id DESC LIMIT 1) AS last_id,
         (SELECT count(*)::int FROM chosen) AS chosen,
         (SELECT count(*)::int FROM picked) AS picked,
         (SELECT count(*)::int FROM marked) AS marked`;

const decodeBatch = (
  row: unknown,
): {
  lastId: string | null;
  chosen: number;
  picked: number;
  marked: number;
} => {
  if (!isRecord(row)) {
    return panic("Invalid decision retirement batch row");
  }
  const lastId = row["last_id"];
  const chosen = row["chosen"];
  const picked = row["picked"];
  const marked = row["marked"];
  return (typeof lastId === "string" || lastId === null) &&
    typeof chosen === "number" &&
    typeof picked === "number" &&
    typeof marked === "number"
    ? { lastId, chosen, picked, marked }
    : panic("Invalid decision retirement batch row");
};

/**
 * One batch of the pass. Rows writers hold are passed over, and the pass
 * waits for them only once a whole lap has marked nothing.
 *
 * A wait the batch's lock timeout ends rolls the batch back, and the runner
 * resumes from the same cursor. So the wait runs from a cursor of its own,
 * `WAIT` and the time the lap ended: a resume within `rescanAfterMs` waits
 * again, a later one walks a new lap first, so a row freed meanwhile behind
 * a page still held is never left waiting on it.
 */
export const createCaseLawDecisionRetirementBatch =
  ({
    rescanAfterMs = RESCAN_AFTER_MS,
    clock = () => Temporal.Now.instant().epochMilliseconds,
  }: {
    rescanAfterMs?: number;
    clock?: () => number;
  } = {}): PendingRowBatch =>
  async ({ tx, size, cursor }) => {
    const run = async (
      form: { after: boolean; skipLocked: boolean },
      bound: string | null,
    ) =>
      decodeBatch(
        (
          await tx.query(batchSql(form), form.after ? [size, bound] : [size])
        ).at(0),
      );
    if (cursor?.startsWith(WAIT) === true) {
      const since = parseIntegerToken(cursor.slice(WAIT.length), {
        sign: "unsigned",
      }).unwrapOr(null);
      const elapsed = since === null ? null : clock() - since;
      // A time from another process's clock ahead of this one reads as long
      // ago too, so no skew keeps the pass waiting past the rescan time.
      if (elapsed === null || elapsed < 0 || elapsed >= rescanAfterMs) {
        return { cursor: null, done: false, value: 0 };
      }
      // Writers held every owed row through a whole lap: the update waits for
      // them, under the batch's lock timeout, and the next lap reads the owed
      // rows again, so a row the wait lost is never taken as done.
      const held = await run({ after: false, skipLocked: false }, null);
      return { cursor: null, done: false, value: held.marked };
    }
    // A lap that has marked nothing yet carries `IDLE_LAP` before its bound; a
    // lap starts idle.
    const idle = cursor === null || cursor.startsWith(IDLE_LAP);
    const bound =
      cursor?.startsWith(IDLE_LAP) === true
        ? cursor.slice(IDLE_LAP.length)
        : cursor;
    // Rows writers hold are passed over: the walk moves past the page it
    // chose, whatever of it was held.
    const free = await run({ after: bound !== null, skipLocked: true }, bound);
    if (free.chosen > 0 && free.lastId !== null) {
      return {
        cursor:
          idle && free.marked === 0 ? `${IDLE_LAP}${free.lastId}` : free.lastId,
        done: false,
        value: free.marked,
      };
    }
    // The pass ends only when, read from the start, none is owed.
    if (bound === null) {
      return { cursor: null, done: true, value: 0 };
    }
    // The end of a lap that may have passed rows over: start again.
    if (!idle) {
      return { cursor: null, done: false, value: 0 };
    }
    // A whole lap marked nothing: the next batch waits.
    return { cursor: `${WAIT}${String(clock())}`, done: false, value: 0 };
  };

export const caseLawDecisionRetirementBatch =
  createCaseLawDecisionRetirementBatch();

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
      batch: caseLawDecisionRetirementBatch,
    },
    options,
  );

export const CASE_LAW_DECISION_RETIREMENT_BACKFILL =
  createCaseLawDecisionRetirementBackfill();
