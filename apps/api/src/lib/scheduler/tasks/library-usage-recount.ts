import {
  LIBRARY_USAGE_PURGE_BATCH_SIZE,
  LIBRARY_USAGE_RECOUNT_BATCH_SIZE,
  purgeExpiredLibraryUses,
  recountDueLibraryUsage,
} from "@/api/lib/library-usage/recount";
import type { SchedulerTask } from "@/api/lib/scheduler/types";

export const RECOUNT_LIBRARY_USAGE_TASK = "library.recountUsage" as const;

/** Batches one run takes of each queue before it hands the rest to a
 *  continuation, so a run stays bounded however much is due. */
const LIBRARY_USAGE_BATCHES_PER_RUN = 8;

/**
 * Keeps library usage counts current: recounts the items a use, an erasure or
 * the moving window marked due, then purges uses older than the window. All
 * progress is in the rows themselves (an item's due time, a use's age), so a
 * run that stops anywhere leaves the rest due for the next one.
 */
export const recountLibraryUsage: SchedulerTask = async ({
  db,
  dueAt,
  logger,
  scheduleContinuation,
  signal,
}) => {
  signal.throwIfAborted();
  // Counts describe current state, so they are judged when the run was
  // claimed, not at its slot: a slot left overdue across midnight would
  // judge a window that ends before uses already recorded.
  const now = dueAt.claimedAtDate();
  let recounted = 0;
  let recountBacklog = false;
  for (let batch = 0; batch < LIBRARY_USAGE_BATCHES_PER_RUN; batch += 1) {
    if (signal.aborted) {
      return;
    }
    // db-await-in-loop: bounded batches of one skip-locked recount each.
    const count = await recountDueLibraryUsage(db, now);
    recounted += count;
    recountBacklog = count === LIBRARY_USAGE_RECOUNT_BATCH_SIZE;
    if (!recountBacklog) {
      break;
    }
  }
  let purged = 0;
  let purgeBacklog = false;
  for (let batch = 0; batch < LIBRARY_USAGE_BATCHES_PER_RUN; batch += 1) {
    if (signal.aborted) {
      return;
    }
    // db-await-in-loop: bounded batches of one skip-locked purge each.
    const count = await purgeExpiredLibraryUses(db, now);
    purged += count;
    purgeBacklog = count === LIBRARY_USAGE_PURGE_BATCH_SIZE;
    if (!purgeBacklog) {
      break;
    }
  }
  logger.info("scheduler.library_usage_recounted", {
    "libraryUsage.recounted": recounted,
    "libraryUsage.purged": purged,
  });
  if ((recountBacklog || purgeBacklog) && !signal.aborted) {
    // The rest is due at once: a second after this run was claimed.
    scheduleContinuation(new Date(dueAt.claimedAtDate().getTime() + 1000));
  }
};
