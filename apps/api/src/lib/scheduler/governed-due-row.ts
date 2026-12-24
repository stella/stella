import { Result } from "better-result";

import {
  BackfillHeldError,
  type createScriptBackfillRuntime,
} from "@/api/db/backfill-runtime";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { createCursorPage } from "@/api/lib/pagination";
import { rowIdCursor, walkDueRows } from "@/api/lib/scheduler/due-row-walk";
import {
  schedulerFailureCause,
  SchedulerItemsFailed,
  type SchedulerTask,
  SchedulerTaskFailure,
} from "@/api/lib/scheduler/types";

const DUE_ROWS_PER_RUN = 1;

const dueRowFailed = failureSink({
  event: "scheduler.governed_due_row_failed",
  expected: [],
});

type GovernedRuntime = Pick<
  ReturnType<typeof createScriptBackfillRuntime>,
  "close" | "step"
>;

export type DueRowAttempt =
  /**
   * The row's work ran to its end. `nextDueAt` is when more work of the same
   * row is due, null when none is left or the attempt got nowhere.
   */
  | { type: "worked"; nextDueAt: Date | null }
  /** Tried and not done: the attempt set the row's next time itself. */
  | { type: "moved-back" }
  | { type: "failed"; error: unknown };

type WorkGovernedDueRowOptions<Id extends string, Row extends { id: Id }> = {
  context: Parameters<SchedulerTask>[0];
  /** The call closes it. */
  runtime: GovernedRuntime;
  brandId: (id: string) => Id;
  /** Due rows after `after`, ordered by id. */
  readDue: (options: { after: Id | null; limit: number }) => Promise<Row[]>;
  attempt: (row: Row) => Promise<DueRowAttempt>;
  failureMessage: string;
};

type StepOutcome = Result<"ran" | "held", unknown>;

/** Run `work` in one step of the runtime, unless the governor holds it. */
const stepUnlessHeld = async (
  runtime: GovernedRuntime,
  work: () => Promise<void>,
): Promise<StepOutcome> => {
  const stepped = await Result.tryPromise({
    try: async () =>
      await runtime.step(async () => {
        await work();
        return { cursor: null, done: true, value: null };
      }),
    catch: (cause) => cause,
  });
  if (Result.isOk(stepped)) {
    return Result.ok("ran");
  }
  return stepped.error instanceof BackfillHeldError
    ? Result.ok("held")
    : Result.err(stepped.error);
};

/**
 * Work on one due row per run, when the load governor admits it, in the laps
 * of `walkDueRows`.
 *
 * A step keeps a connection of the scheduler's pool in a transaction for as
 * long as its work takes, and the walk stores its cursor through that pool.
 * So the walk runs between two steps, never inside one: the first only asks
 * the governor, before the cursor moves; the second holds the shared slot
 * while the row is worked on. A row the second step does not admit is passed
 * over: nothing of it changes, it is counted apart from the tried ones, and
 * the next lap meets it again. A row with more work already due asks for a
 * continuation, where the walk alone would leave a lap's last row to the clock.
 *
 * A row's own failure is observed and fails the run by the row's name only:
 * a statement timeout as the run's cause would count towards parking the job,
 * and one row would then stop every other.
 */
export const workGovernedDueRow = async <
  Id extends string,
  Row extends { id: Id },
>({
  context,
  runtime,
  brandId,
  readDue,
  attempt,
  failureMessage,
}: WorkGovernedDueRowOptions<Id, Row>): Promise<
  Result<void, SchedulerTaskFailure>
> => {
  const { dueAt, job, logger, runId, scheduleContinuation, signal } = context;
  const decodeCursor = rowIdCursor(brandId);
  const failed: Id[] = [];
  const failure = (cause: unknown) =>
    Result.err(
      new SchedulerTaskFailure({
        message: failureMessage,
        cause: schedulerFailureCause(cause),
      }),
    );

  const attemptRow = async (row: Row): Promise<DueRowAttempt> => {
    const attempted = await Result.tryPromise({
      try: async () => await attempt(row),
      catch: (cause) => cause,
    });
    const end: DueRowAttempt = Result.isOk(attempted)
      ? attempted.value
      : { type: "failed", error: attempted.error };
    if (end.type === "failed") {
      failed.push(row.id);
      observeFailure(end.error, {
        sink: dueRowFailed,
        ctx: { jobId: job.id, runId, operation: job.task },
      });
    }
    return end;
  };

  const workRow = async (row: Row) => {
    const ends: DueRowAttempt[] = [];
    const stepped = await stepUnlessHeld(runtime, async () => {
      signal.throwIfAborted();
      ends.push(await attemptRow(row));
    });
    const attempted = ends.at(0);
    // Only a hold passes a row over; a step that broke off has failed.
    const end =
      attempted?.type ?? (Result.isOk(stepped) ? "passed-over" : "failed");
    logger.info("scheduler.governed_due_row", {
      "scheduler.job_id": job.id,
      "dueRows.worked": end === "worked" ? 1 : 0,
      "dueRows.movedBack": end === "moved-back" ? 1 : 0,
      "dueRows.failed": end === "failed" ? 1 : 0,
      "dueRows.passedOver": end === "passed-over" ? 1 : 0,
    });
    const claimedAt = dueAt.claimedAtDate();
    if (
      attempted?.type === "worked" &&
      attempted.nextDueAt !== null &&
      attempted.nextDueAt <= claimedAt
    ) {
      scheduleContinuation(claimedAt);
    }
    return stepped;
  };

  const walked = await Result.tryPromise({
    try: async () => {
      try {
        const admitted = await stepUnlessHeld(
          runtime,
          async () => await Promise.resolve(),
        );
        if (Result.isError(admitted) || admitted.value === "held") {
          return admitted;
        }
        let stepped: StepOutcome = admitted;
        await walkDueRows({
          context,
          decodeCursor,
          readPage: async (after) =>
            createCursorPage({
              rows: await readDue({ after, limit: DUE_ROWS_PER_RUN + 1 }),
              limit: DUE_ROWS_PER_RUN,
              cursorForItem: ({ id }) => id,
            }),
          work: async (rows) => {
            const row = rows.at(0);
            if (row !== undefined) {
              stepped = await workRow(row);
            }
          },
        });
        return stepped;
      } finally {
        await runtime.close();
      }
    },
    catch: (cause) => cause,
  });
  if (Result.isError(walked)) {
    return failure(walked.error);
  }
  if (Result.isError(walked.value)) {
    return failure(walked.value.error);
  }
  return failed.length === 0
    ? Result.ok(undefined)
    : Result.err(
        new SchedulerTaskFailure({
          message: failureMessage,
          cause: new SchedulerItemsFailed({
            message: failureMessage,
            items: failed,
          }),
          nextRun: "continuation",
        }),
      );
};
