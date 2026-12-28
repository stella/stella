import { panic } from "better-result";
import { and, eq } from "drizzle-orm";

import { isUuid } from "@stll/uuid-codec";

import { schedulerJobs } from "@/api/db/schema";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import type { Page } from "@/api/lib/pagination";
import type {
  SchedulerJob,
  SchedulerTaskContext,
} from "@/api/lib/scheduler/types";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

/** The key of a job's payload that holds where its next run starts. */
const WALK_CURSOR_KEY = "walkCursor";

/**
 * Why a run of a walk stopped: `drained` after the last due row, the others
 * with due rows left, which the next run starts at.
 */
export type DueRowWalkEnd = "drained" | "continued" | "lease-lost";

export type DueRowWalkContext = Pick<
  SchedulerTaskContext,
  | "db"
  | "dueAt"
  | "job"
  | "logger"
  | "payload"
  | "runId"
  | "scheduleContinuation"
  | "signal"
>;

type WalkDueRowsOptions<Row, Cursor> = {
  context: DueRowWalkContext;
  /** Read a cursor `readPage` returned as text; null when it is no cursor. */
  decodeCursor: (text: string) => Cursor | null;
  /** One page in a fixed total order, from the start when `after` is null. */
  readPage: (
    after: Cursor | null,
  ) => Promise<Pick<Page<Row>, "items" | "nextCursor">>;
  /** Work on one page. A row it leaves behind is met again on the next lap. */
  work: (rows: Row[]) => Promise<void>;
};

type StoredCursorOwner = {
  job: Pick<SchedulerJob, "id">;
  logger: Pick<SchedulerTaskContext["logger"], "warn">;
};

type StoredCursorOptions<Cursor> = {
  stored: unknown;
  decode: (stored: unknown) => Cursor | null;
};

/**
 * Where the last run stopped. A stored value this version cannot read starts
 * a new lap: the job keeps its payload, so failing on it would fail every run.
 * A job may use it only when meeting its rows again is harmless.
 */
export const readStoredCursor = <Cursor>(
  { job, logger }: StoredCursorOwner,
  { stored, decode }: StoredCursorOptions<Cursor>,
): Cursor | null => {
  if (stored === null || stored === undefined) {
    return null;
  }
  const cursor = decode(stored);
  if (cursor === null) {
    logger.warn("scheduler.due_row_cursor_unreadable", {
      "scheduler.job_id": job.id,
    });
  }
  return cursor;
};

/** Reads a stored row id; null when the value is no id. */
export const rowIdCursor =
  <Id>(brand: (id: string) => Id) =>
  (stored: unknown): Id | null =>
    typeof stored === "string" && isUuid(stored) ? brand(stored) : null;

/** False when another runner took the job over. */
const storeCursor = async (
  { db, job, runId }: DueRowWalkContext,
  cursor: string | null,
): Promise<boolean> => {
  const leaseToken =
    job.lockedBy ?? panic("A due row walk requires a scheduler lease");
  return await withAggregateTransaction(db, async (tx) => {
    const stored = await tx
      .update(schedulerJobs)
      .set({ payload: { ...job.payload, [WALK_CURSOR_KEY]: cursor } })
      .where(
        and(
          eq(schedulerJobs.id, job.id),
          eq(schedulerJobs.lockedBy, leaseToken),
        ),
      )
      .returning({ id: schedulerJobs.id });
    await recordSystemAudit(tx, "system:due-row-walk", {
      subject: runId,
      counts: { storedCursors: stored.length },
    });
    return stored.length > 0;
  });
};

/**
 * Walk due rows in laps, one page per run, so rows that stay due (a refused or
 * failed deletion) are tried once per lap and never keep the rows behind them
 * waiting. A run starts where the last one stopped, and at the first row again
 * once a lap is complete. With rows left it asks for a continuation, so what a
 * run reads and writes does not grow with the rows that are due.
 *
 * The cursor moves past a page before the page is worked on: a page that ends
 * the run is not the first thing the next run meets. A lap of one page stores
 * nothing. A stored cursor that cannot be read starts a new lap. The job's
 * definition needs `payloadUpdate: "preserve"`.
 */
export const walkDueRows = async <Row, Cursor>({
  context,
  decodeCursor,
  readPage,
  work,
}: WalkDueRowsOptions<Row, Cursor>): Promise<DueRowWalkEnd> => {
  const stored = context.payload?.[WALK_CURSOR_KEY] ?? null;
  const after = readStoredCursor(context, {
    stored,
    decode: (value) => (typeof value === "string" ? decodeCursor(value) : null),
  });
  const { items, nextCursor } = await readPage(after);
  // A stopped run must not move the cursor past a page it will not work on.
  context.signal.throwIfAborted();
  if (nextCursor !== null && decodeCursor(nextCursor) === null) {
    return panic("A due row walk cannot read the cursor of its own page");
  }
  if (
    (nextCursor !== null || stored !== null) &&
    !(await storeCursor(context, nextCursor))
  ) {
    return "lease-lost";
  }
  await work(items);
  if (nextCursor === null) {
    return "drained";
  }
  // The claim instant is already past, so the continuation is due at once.
  context.scheduleContinuation(context.dueAt.claimedAtDate());
  return "continued";
};
