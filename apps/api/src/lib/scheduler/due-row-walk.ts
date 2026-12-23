import { panic } from "better-result";
import { and, eq } from "drizzle-orm";

import { schedulerJobs } from "@/api/db/schema";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import type { Page } from "@/api/lib/pagination";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

/** The key of a job's payload that holds where its next run starts. */
const WALK_CURSOR_KEY = "walkCursor";
const CONTINUATION_DELAY_MS = 1000;

/**
 * Why a walk stopped: `drained` after the last due row, the others with due
 * rows left, which the next run starts at.
 */
export type DueRowWalkEnd = "drained" | "page-cap" | "deadline" | "lease-lost";

type WalkContext = Pick<
  SchedulerTaskContext,
  | "db"
  | "dueAt"
  | "job"
  | "payload"
  | "runId"
  | "scheduleContinuation"
  | "signal"
>;

type WalkDueRowsOptions<Row> = {
  context: WalkContext;
  /** One page in a fixed total order, from the start when `after` is null. */
  readPage: (
    after: string | null,
  ) => Promise<Pick<Page<Row>, "items" | "nextCursor">>;
  /** Work on one page. A row it leaves behind is met again on the next lap. */
  work: (rows: Row[]) => Promise<void>;
  maxPages: number;
  /** Whether the run has used up its time. Asked after each page. */
  isOverdue: () => boolean;
};

const storedCursor = (payload: WalkContext["payload"]): string | null => {
  const cursor = payload?.[WALK_CURSOR_KEY] ?? null;
  return cursor === null || typeof cursor === "string"
    ? cursor
    : panic("A due row walk stores its cursor as text");
};

/** False when another runner took the job over. */
const storeCursor = async (
  { db, job, runId }: WalkContext,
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
 * Walk due rows in laps, so rows that stay due (a refused or failed deletion)
 * are tried once per lap and never keep the rows behind them waiting. A run
 * starts where the last one stopped, and at the first row again once a lap is
 * complete.
 *
 * The cursor moves past a page before the page is worked on: a page that ends
 * the run is not the first thing the next run meets. A walk of one page
 * stores nothing. The job's definition needs `payloadUpdate: "preserve"`.
 */
export const walkDueRows = async <Row>({
  context,
  readPage,
  work,
  maxPages,
  isOverdue,
}: WalkDueRowsOptions<Row>): Promise<DueRowWalkEnd> => {
  let after = storedCursor(context.payload);
  let isStored = after !== null;
  let end: DueRowWalkEnd = "page-cap";
  for (let page = 0; page < maxPages; page += 1) {
    context.signal.throwIfAborted();
    // db-await-in-loop: one bounded page per round, up to maxPages.
    const { items, nextCursor } = await readPage(after);
    if (nextCursor !== null || isStored) {
      // db-await-in-loop: the cursor moves on before its page is worked on.
      if (!(await storeCursor(context, nextCursor))) {
        return "lease-lost";
      }
      isStored = nextCursor !== null;
    }
    await work(items);
    after = nextCursor;
    if (after === null) {
      return "drained";
    }
    if (isOverdue()) {
      end = "deadline";
      break;
    }
  }
  context.scheduleContinuation(
    new Date(context.dueAt.claimedAtDate().getTime() + CONTINUATION_DELAY_MS),
  );
  return end;
};
