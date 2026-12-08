/** Why a scheduler job stopped running until a release changes it. */
export const SCHEDULER_JOB_PARK_REASONS = ["statement-timeout"] as const;
export type SchedulerJobParkReason =
  (typeof SCHEDULER_JOB_PARK_REASONS)[number];

/** Runs in a row that ended on a statement timeout before the job parks. */
export const SCHEDULER_STATEMENT_TIMEOUTS_TO_PARK = 5;

/** The longest a statement-timeout backoff waits before the next run. */
export const SCHEDULER_STATEMENT_TIMEOUT_BACKOFF_CAP_MS = 60 * 60_000;
