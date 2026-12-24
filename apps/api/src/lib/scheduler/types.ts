import { type Result, TaggedError, UnhandledException } from "better-result";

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

/**
 * A task's failed run. The runner grades and fingerprints this failure with
 * its cause chain, so the cause is always an error that names what failed:
 * a bare value (ids, counts, a settled record) would grade as unclassified.
 *
 * A failure drops the continuation the task asked for: the job waits for its
 * schedule. With `nextRun: "continuation"` the continuation counts, for items
 * that failed on their own and hold up none of the rest. A statement timeout
 * backs off either way.
 */
export class SchedulerTaskFailure extends TaggedError("SchedulerTaskFailure")<{
  message: string;
  cause: Error;
  nextRun?: "continuation";
}> {}

/**
 * The cause for a value a `catch` or an untyped Result left as `unknown`: an
 * Error stays itself, anything else is carried inside `UnhandledException`.
 */
export const schedulerFailureCause = (cause: unknown): Error =>
  cause instanceof Error ? cause : new UnhandledException({ cause });

/**
 * Items of one run failed without an error of their own to report: `items`
 * names them (rows, shards, policies). A failure that has an error of its own
 * passes that error as the cause instead.
 */
export class SchedulerItemsFailed extends TaggedError("SchedulerItemsFailed")<{
  message: string;
  items: readonly string[];
}> {}

/** Why a task did not do its work on a tick it was due for. */
export type SchedulerTaskDeclineReason =
  /** The account the work runs as was deleted. */
  | "ActorMissing"
  /** The member the work runs as must first set up two-factor authentication. */
  | "ActorTwoFactorSetupRequired"
  /** The member the work runs as may not do it in this matter. */
  | "ActorUnauthorized"
  /** The work already ran as often as one day allows. */
  | "DailyLimitReached"
  /** The matter the work belongs to is missing or takes no changes. */
  | "MatterUnavailable"
  /** The work could not start; the error was reported where it happened. */
  | "StartFailed";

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
