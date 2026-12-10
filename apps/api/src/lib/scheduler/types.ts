import { type Result, TaggedError } from "better-result";

import { declareFingerprintFields } from "@stll/errors";

import type { rootDb } from "@/api/db/root";
import type { schedulerJobs, SchedulerPayload } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import type { logger } from "@/api/lib/observability/logger";
import type { DueSlot } from "@/api/lib/scheduler/due-slot";

export type SchedulerJob = typeof schedulerJobs.$inferSelect;

/**
 * The scheduler's database handle. The runner owns the postgres-role
 * connection and hands it to every task, so no task imports it; tests inject
 * a structurally equivalent handle.
 */
export type SchedulerDb = typeof rootDb;

export type SchedulerTaskContext = {
  db: SchedulerDb;
  /**
   * The slot this run was due for (`job.nextRunAt`). Day, week and month
   * decisions read it instead of the wall clock, so a late claim decides
   * exactly as an on-time one would.
   */
  dueAt: DueSlot;
  job: SchedulerJob;
  payload: SchedulerPayload | null;
  runId: SafeId<"schedulerJobRun">;
  scheduleContinuation: (nextRunAt: Date) => void;
  signal: AbortSignal;
  logger: typeof logger;
};

export class SchedulerTaskFailure extends TaggedError("SchedulerTaskFailure")<{
  message: string;
  cause: unknown;
}> {}

/** Why a task did not do its work on a tick it was due for. */
export type SchedulerTaskDeclineReason =
  /** The member the work runs as must first set up two-factor authentication. */
  "ActorTwoFactorSetupRequired";

/**
 * A task's answer for a due tick it could not carry out for a reason the
 * task expected: the run is recorded as skipped with the reason, the job
 * keeps its last success, and its next tick is scheduled as usual. Not a
 * failure: nothing is retried, backed off or reported.
 */
export class SchedulerTaskDeclined extends TaggedError(
  "SchedulerTaskDeclined",
)<{
  message: string;
  reason: SchedulerTaskDeclineReason;
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

export type SchedulerTask =
  | ((context: SchedulerTaskContext) => void)
  | ((
      context: SchedulerTaskContext,
    ) =>
      | Promise<void | Result<
          void,
          SchedulerTaskFailure | SchedulerTaskDeclined
        >>
      | Result<void, SchedulerTaskFailure | SchedulerTaskDeclined>);

export type SchedulerTaskRegistry = ReadonlyMap<string, SchedulerTask>;
