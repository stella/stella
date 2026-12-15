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
 * Decisions per page. Forty keep a page, its projection batches and the
 * citations it decides again included, under the job's page budget and the
 * scheduler's default statement ceiling.
 */
export const REDACTION_TOMBSTONE_BACKFILL_PAGE_SIZE = 40;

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
  parked: readonly ParkedRedactionTombstone[];
};

export type RedactionTombstoneBackfillCompletion =
  { type: "complete" } | { type: "pending"; cursor: string | null };

type Query = {
  query: (
    query: string,
    params?: readonly string[],
  ) => Promise<readonly unknown[]>;
};

/**
 * Where the backfill stands. It is a one-shot job that disables itself, under
 * its lease, once a page past its cursor finds no further redaction audit, so
 * a disabled job is the fixed point, unless it parked a decision, which may
 * still hold its payload. A database with no redaction audit has nothing to
 * backfill, whether or not the job was created yet.
 */
export const readRedactionTombstoneBackfillCompletion = async (
  connection: Query,
): Promise<RedactionTombstoneBackfillCompletion> => {
  const job = (
    await connection.query(
      `SELECT enabled, payload->>'cursor' AS cursor,
              coalesce(payload->'parked', '[]'::jsonb) <> '[]'::jsonb AS has_parked
         FROM public.scheduler_jobs
        WHERE id = $1`,
      [REDACTION_TOMBSTONE_BACKFILL_JOB_ID],
    )
  ).at(0);
  if (
    job !== undefined &&
    (!isRecord(job) ||
      typeof job["enabled"] !== "boolean" ||
      typeof job["has_parked"] !== "boolean" ||
      !(job["cursor"] === null || typeof job["cursor"] === "string"))
  ) {
    return panic("Redaction tombstone backfill job has an invalid shape");
  }
  if (job?.["enabled"] === false && job["has_parked"] === false) {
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
  };
};
