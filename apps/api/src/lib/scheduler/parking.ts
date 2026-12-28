import {
  SCHEDULER_STATEMENT_TIMEOUT_BACKOFF_CAP_MS,
  SCHEDULER_STATEMENT_TIMEOUTS_TO_PARK,
  type SchedulerJobParkReason,
} from "@/api/lib/scheduler/parking-consts";
import { computeNextRunAt } from "@/api/lib/scheduler/schedule";
import type { SchedulerJob } from "@/api/lib/scheduler/types";

const MINUTE_MS = 60_000;

type FailureScheduleOptions = {
  /** The run ended on a statement timeout: `isPgStatementTimeout(error)`. */
  statementTimeout: boolean;
  job: Pick<SchedulerJob, "schedule" | "consecutiveStatementTimeouts">;
  finishedAt: Date;
  /** The continuation a failed run keeps; the job's schedule when undefined. */
  continuationAt: Date | undefined;
  release: string;
};

export type FailureSchedule = {
  nextRunAt: Date;
  consecutiveStatementTimeouts: number;
  parkedReason: SchedulerJobParkReason | null;
  parkedRelease: string | null;
};

/**
 * When a failed run's job runs next, and whether it parks. A run that ended
 * on a statement timeout waits twice as long as the one before, up to an
 * hour, and the fifth in a row parks the job on this release: the next run
 * would read the same rows the same way. Any other failure keeps the job's
 * schedule, or the continuation the run may still have, and clears the count.
 */
export const failureSchedule = ({
  statementTimeout,
  job,
  finishedAt,
  continuationAt,
  release,
}: FailureScheduleOptions): FailureSchedule => {
  const scheduled = computeNextRunAt(job.schedule, finishedAt);
  if (!statementTimeout) {
    return {
      nextRunAt: continuationAt ?? scheduled,
      consecutiveStatementTimeouts: 0,
      parkedReason: null,
      parkedRelease: null,
    };
  }
  const count = job.consecutiveStatementTimeouts + 1;
  const parks = count >= SCHEDULER_STATEMENT_TIMEOUTS_TO_PARK;
  const intervalMs =
    job.schedule.type === "interval" ? job.schedule.everyMs : MINUTE_MS;
  const backoffMs = Math.min(
    intervalMs * 2 ** count,
    SCHEDULER_STATEMENT_TIMEOUT_BACKOFF_CAP_MS,
  );
  const backedOff = new Date(finishedAt.getTime() + backoffMs);
  return {
    nextRunAt: backedOff > scheduled ? backedOff : scheduled,
    consecutiveStatementTimeouts: Math.min(
      count,
      SCHEDULER_STATEMENT_TIMEOUTS_TO_PARK,
    ),
    parkedReason: parks ? "statement-timeout" : null,
    parkedRelease: parks ? release : null,
  };
};
