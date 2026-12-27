import { sharepointWriteRunQueue } from "@/api/handlers/sharepoint/write-runs/run-queue";
import {
  documentRunReconciler,
  documentRunReconcileTask,
  sweepDocumentRuns,
} from "@/api/lib/queue/document-run-reconcile";

export const RECONCILE_SHAREPOINT_WRITE_RUNS_TASK =
  "sharepoint.reconcileWriteRuns" as const;

/**
 * Closes writes to SharePoint that will not start or lost their worker, hands
 * the queued ones the queue holds no job for back to it, and deletes those
 * past their retention.
 */
export const reconcileSharepointWriteRuns = documentRunReconcileTask(
  "scheduler.sharepoint_write_runs_reconciled",
  async (db) => [
    await sweepDocumentRuns(
      db,
      documentRunReconciler("sharepointWriteRuns", sharepointWriteRunQueue),
    ),
  ],
);
