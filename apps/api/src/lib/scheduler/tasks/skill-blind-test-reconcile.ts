import {
  documentRunReconciler,
  documentRunReconcileTask,
  sweepDocumentRuns,
} from "@/api/lib/queue/document-run-reconcile";
import { skillBlindTestQueue } from "@/api/lib/skill-blind-tests/run-queue";

export const RECONCILE_SKILL_BLIND_TESTS_TASK =
  "skillBlindTests.reconcileQueuedRuns" as const;

/** Fail stuck blind tests and re-drive the ones no job owns anymore. */
export const reconcileSkillBlindTests = documentRunReconcileTask(
  "scheduler.skill_blind_tests_reconciled",
  async (db) => [
    await sweepDocumentRuns(
      db,
      documentRunReconciler("skillBlindTests", skillBlindTestQueue),
    ),
  ],
);
