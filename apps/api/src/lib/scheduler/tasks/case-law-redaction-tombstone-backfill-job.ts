import { panic } from "better-result";

import { isRecord } from "@/api/lib/type-guards";

/**
 * The redaction tombstone backfill's job and its completion, apart from the
 * task so the online phase can read where the backfill stands without loading
 * the task's writers.
 */
export const REDACTION_TOMBSTONE_BACKFILL_JOB_ID =
  "caseLaw.backfillRedactionTombstones.v3";

/**
 * Decisions per page. Thirty-two keep a page under the job's page budget and
 * the scheduler's default statement ceiling, with the citations it decides
 * again and its erasure in every active index generation included.
 */
export const REDACTION_TOMBSTONE_BACKFILL_PAGE_SIZE = 32;

/**
 * A decision the backfill passed over untombstoned, and why. The job reads
 * pending while it holds one; enabling it again with an empty payload takes
 * every audited decision again, and pages already repaired change nothing.
 */
type ParkedRedactionTombstone = {
  decisionId: string;
  reason: "statement-timeout";
};

/** Where the next page starts, how many decisions it takes, what was parked. */
export type RedactionTombstoneBackfillProgress = {
  cursor: string | null;
  pageSize: number;
  /**
   * The decisions the next page takes instead of reading the audits, when
   * the last page rolled back: the same ones, or the first half of them. An
   * audit written since can then not stand in for one that ran out of time.
   */
  carried: readonly string[];
  parked: readonly ParkedRedactionTombstone[];
  /**
   * Runs another transaction's lock turned away since the cursor last
   * advanced, by a repaired page or a parked decision. The last one allowed
   * disables the job, which then continues from its cursor once enabled
   * again.
   */
  lockTimeouts: number;
};

/** Why a backfill is pending: still at work, or stopped short and on what. */
type RedactionTombstoneBackfillPendingReason =
  "running" | "lock-timeout" | ParkedRedactionTombstone["reason"];

export type RedactionTombstoneBackfillCompletion =
  | { type: "complete" }
  | {
      type: "pending";
      cursor: string | null;
      reason: RedactionTombstoneBackfillPendingReason;
    };

type Query = {
  query: (
    query: string,
    params?: readonly string[],
  ) => Promise<readonly unknown[]>;
};

const pendingReasonOf = (
  value: unknown,
): RedactionTombstoneBackfillPendingReason | null => {
  switch (value) {
    case null:
    case "running":
    case "lock-timeout":
    case "statement-timeout":
      return value;
    default:
      return panic("Redaction tombstone backfill job has an invalid shape");
  }
};

/**
 * Where the backfill stands. It is a one-shot job that disables itself, under
 * its lease, once a page past its cursor finds no further redaction audit, so
 * a disabled job is the fixed point, unless it stopped on locks before that,
 * or parked a decision or still carries some of a page that timed out, which
 * may hold their payload. A database with no redaction audit has nothing to
 * backfill, whether or not the job was created yet.
 */
export const readRedactionTombstoneBackfillCompletion = async (
  connection: Query,
): Promise<RedactionTombstoneBackfillCompletion> => {
  const job = (
    await connection.query(
      `SELECT enabled, payload->>'cursor' AS cursor,
              CASE
                WHEN enabled THEN 'running'
                WHEN coalesce(payload->'lockTimeouts', '0'::jsonb) <> '0'::jsonb
                  THEN 'lock-timeout'
                WHEN coalesce(payload->'parked', '[]'::jsonb) <> '[]'::jsonb
                  OR coalesce(payload->'carried', '[]'::jsonb) <> '[]'::jsonb
                  THEN 'statement-timeout'
              END AS reason
         FROM public.scheduler_jobs
        WHERE id = $1`,
      [REDACTION_TOMBSTONE_BACKFILL_JOB_ID],
    )
  ).at(0);
  if (
    job !== undefined &&
    (!isRecord(job) ||
      !(job["cursor"] === null || typeof job["cursor"] === "string"))
  ) {
    return panic("Redaction tombstone backfill job has an invalid shape");
  }
  // A job not created yet has its whole range ahead of it.
  const reason = job === undefined ? "running" : pendingReasonOf(job["reason"]);
  if (reason === null) {
    return { type: "complete" };
  }
  const audits = await connection.query(
    `SELECT 1 FROM public.case_law_index_jobs
      WHERE operation = 'redact' AND decision_id IS NOT NULL
      LIMIT 1`,
  );
  if (audits.length === 0) {
    return { type: "complete" };
  }
  const cursor = job?.["cursor"];
  return {
    type: "pending",
    cursor: typeof cursor === "string" ? cursor : null,
    reason,
  };
};
