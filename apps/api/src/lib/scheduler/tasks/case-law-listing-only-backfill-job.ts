import { panic } from "better-result";

import { SCHEDULER_BACKFILL_IDS } from "@/api/lib/scheduler/backfill-config";
import { isRecord } from "@/api/lib/type-guards";

/**
 * The listing-only backfill's job and its completion, apart from the task so
 * a later online step (the validation of a NOT NULL check on `listing_only`
 * and `published`) can read where the backfill stands without loading the
 * task's writers.
 */
export const CASE_LAW_LISTING_ONLY_BACKFILL_JOB_ID =
  SCHEDULER_BACKFILL_IDS.listingOnly;

/**
 * The decisions the backfill owes: stored before `listing_only` existed, or
 * between its migration and `published`'s (`listing_only` set, `published`
 * not). Both triggers derive every write since, so no later write adds one.
 */
export const CASE_LAW_LISTING_ONLY_OWED =
  "(listing_only IS NULL OR published IS NULL)";

export type CaseLawListingOnlyBackfillCompletion =
  { type: "complete" } | { type: "pending"; cursor: string | null };

export const listingOnlyBackfillComplete = (
  job: { enabled: boolean; completed: boolean } | undefined,
) => job?.enabled === false && job.completed;

type Query = {
  query: (
    query: string,
    params?: readonly string[],
  ) => Promise<readonly unknown[]>;
};

/**
 * Where the backfill stands. The one-shot job, under its lease, disables
 * itself and records `completed` in the transaction of the window that ends
 * its walk, and that pair is its fixed point: every decision then holds both
 * columns (no underived row is left), and the triggers keep it so. A job
 * disabled without `completed` (by an operator) is not. Until then, also
 * before the job is first registered, it reads pending with the walk's
 * cursor.
 */
export const readCaseLawListingOnlyBackfillCompletion = async (
  connection: Query,
): Promise<CaseLawListingOnlyBackfillCompletion> => {
  const job = (
    await connection.query(
      `SELECT job.enabled,
              coalesce(job.payload->'completed' = 'true'::jsonb, false) AS completed,
              state.cursor
         FROM public.scheduler_jobs AS job
         LEFT JOIN public.database_backfill_states AS state ON state.name = job.id
        WHERE job.id = $1`,
      [CASE_LAW_LISTING_ONLY_BACKFILL_JOB_ID],
    )
  ).at(0);
  if (job === undefined) {
    return { type: "pending", cursor: null };
  }
  if (
    !isRecord(job) ||
    typeof job["enabled"] !== "boolean" ||
    typeof job["completed"] !== "boolean" ||
    !(job["cursor"] === null || typeof job["cursor"] === "string")
  ) {
    return panic("Listing-only backfill job has an invalid shape");
  }
  if (
    listingOnlyBackfillComplete({
      enabled: job["enabled"],
      completed: job["completed"],
    })
  ) {
    return { type: "complete" };
  }
  return { type: "pending", cursor: job["cursor"] };
};
