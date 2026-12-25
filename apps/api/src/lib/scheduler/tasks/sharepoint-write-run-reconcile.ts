import { panic } from "better-result";

import {
  closeAbandonedSharepointWriteRuns,
  deleteExpiredSharepointWriteRuns,
  reconcileQueuedSharepointWriteRuns,
  refuseUnstartedSharepointWriteRuns,
} from "@/api/handlers/sharepoint/write-runs/run-queue";
import type { SchedulerTask } from "@/api/lib/scheduler/types";

export const RECONCILE_SHAREPOINT_WRITE_RUNS_TASK =
  "sharepoint.reconcileWriteRuns" as const;

/**
 * Closes writes to SharePoint that will not start or lost their worker, hands
 * the queued ones the queue holds no job for back to it, and deletes those
 * past their retention.
 */
export const reconcileSharepointWriteRuns: SchedulerTask = async ({
  db,
  logger,
  signal,
}) => {
  if (signal.aborted) {
    panic("SchedulerAborted");
  }
  const abandoned = await closeAbandonedSharepointWriteRuns(db);
  const unstarted = await refuseUnstartedSharepointWriteRuns(db);
  const { handedOff, scanned, unattributed } =
    await reconcileQueuedSharepointWriteRuns({ db });
  const expired = await deleteExpiredSharepointWriteRuns(db);
  logger.info("scheduler.sharepoint_write_runs_reconciled", {
    "sharepointWriteRuns.abandoned": abandoned,
    "sharepointWriteRuns.expired": expired,
    "sharepointWriteRuns.requeued": handedOff,
    "sharepointWriteRuns.scanned": scanned,
    "sharepointWriteRuns.unattributed": unattributed,
    "sharepointWriteRuns.unstarted": unstarted,
  });
};
