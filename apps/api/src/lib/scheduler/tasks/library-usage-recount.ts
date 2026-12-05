import type { SchedulerTask } from "@/api/lib/scheduler/types";
import {
  LIBRARY_USAGE_PURGE_BATCH_SIZE,
  LIBRARY_USAGE_RECOUNT_BATCH_SIZE,
  purgeExpiredLibraryUses,
  recountDueLibraryUsage,
} from "@/api/lib/templates/library-usage/recount";

export const RECOUNT_LIBRARY_USAGE_TASK = "library.recountUsage" as const;

/**
 * Keeps library usage counts current: recounts one batch of the items a use,
 * an erasure or the moving window marked due, then purges one batch of uses
 * older than the window. A full batch hands the rest to a continuation, so
 * every run reads and writes one batch of each queue however much is due.
 * All progress is in the rows themselves (an item's due time, a use's age),
 * so a run that stops anywhere leaves the rest due for the next one.
 */
export const recountLibraryUsage: SchedulerTask = async ({
  db,
  dueAt,
  logger,
  runId,
  scheduleContinuation,
  signal,
}) => {
  signal.throwIfAborted();
  // Counts describe current state, so they are judged when the run was
  // claimed, not at its slot: a slot left overdue across midnight would
  // judge a window that ends before uses already recorded.
  const now = dueAt.claimedAtDate();
  const recounted = await recountDueLibraryUsage(db, { now, runId });
  if (signal.aborted) {
    return;
  }
  const purged = await purgeExpiredLibraryUses(db, { now, runId });
  logger.info("scheduler.library_usage_recounted", {
    "libraryUsage.recounted": recounted,
    "libraryUsage.purged": purged,
  });
  if (
    recounted === LIBRARY_USAGE_RECOUNT_BATCH_SIZE ||
    purged === LIBRARY_USAGE_PURGE_BATCH_SIZE
  ) {
    // The rest is due at once: a second after this run was claimed.
    scheduleContinuation(new Date(dueAt.claimedAtDate().getTime() + 1000));
  }
};
