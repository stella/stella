import { ACCOUNT_EXPORT_PROJECTIONS } from "@/api/account-export-projections";
import { RETIRED_BULLMQ_QUEUES } from "@/api/bullmq-queue-hosts";
import { rootDb } from "@/api/db/root";
import { initDataExportWorker } from "@/api/handlers/data-exports/data-export-worker";
import { initReportExportWorker } from "@/api/handlers/reports/report-export-queue";
import { SHAREPOINT_LINKED_WRITE_GATE } from "@/api/handlers/sharepoint/sync/agent-write";
import { initSharepointWriteRunWorker } from "@/api/handlers/sharepoint/write-runs/run-queue";
import { initAccountDeletionCleanupWorker } from "@/api/lib/account-deletion-cleanup-queue";
import { createAccountExportWorker } from "@/api/lib/account-export/queue";
import { initLawSuggestionWorker } from "@/api/lib/agent-skills/law-suggestion-queue";
import { detached } from "@/api/lib/analytics/capture";
import { createBilingualRunWorker } from "@/api/lib/bilingual/run-queue";
import {
  clearRetiredBullMqQueues,
  createBullMqWorkerHost,
} from "@/api/lib/bullmq-queue";
import type { BullMqWorkerHostMode } from "@/api/lib/bullmq-queue";
import { assertDatabaseLoginPosture } from "@/api/lib/db/assert-database-login-posture";
import { initDocumentDeadlineScoutWorker } from "@/api/lib/document-deadline-scout-worker";
import { initDocumentReviewRunWorker } from "@/api/lib/document-review/run-queue";
import { initDocumentTranslationRunWorker } from "@/api/lib/document-translation/run-queue";
import { initDocumentDescriptionWorker } from "@/api/lib/document-understanding/description-worker";
import { initUploadedMailCorrespondenceWorker } from "@/api/lib/email/inbound/upload-queue";
import { initNotificationEmailWorker } from "@/api/lib/email/notification-email-worker";
import { initEntityDeletionCleanupWorker } from "@/api/lib/entity-deletion-cleanup-queue";
import { initFactExtractionRunWorker } from "@/api/lib/lists/generation/run-queue";
import { initListVerificationRunWorker } from "@/api/lib/lists/verification/run-queue";
import { initPushDeliveryWorker } from "@/api/lib/push/push-delivery-worker";
import { initTimerActivityWorker } from "@/api/lib/push/timer-activity-worker";
import { initRecordingTranscriptionRunWorker } from "@/api/lib/recording-transcription/run-queue";
import { initSkillBlindTestWorker } from "@/api/lib/skill-blind-tests/run-queue";
import { initStyleSetPackageCleanupWorker } from "@/api/lib/style-set-package-cleanup-queue";
import { initDocumentNamingWorker } from "@/api/lib/uploads/document-naming/worker";
import { initWorkflowWorkers } from "@/api/lib/workflow-queue";

/**
 * The workers the HTTP server hosts in-process. The host check holds this
 * list to exactly the queues `BULLMQ_QUEUE_HOSTS` assigns to `api`, using the
 * queue names each starter reports, so a queue cannot be declared without
 * the worker that drains it being started and closed here. The host owns the
 * root connection and hands it to every worker.
 */
export const initApiBackgroundWorkers = async (mode: BullMqWorkerHostMode) => {
  await assertDatabaseLoginPosture(rootDb);
  if (mode === "enabled") {
    // No boot waits on it: nothing reads these queues.
    detached(
      async () => await clearRetiredBullMqQueues(RETIRED_BULLMQ_QUEUES),
      "api-background-workers.clear-retired-queues",
    );
  }
  return createBullMqWorkerHost("api", { db: rootDb }, mode, [
    initAccountDeletionCleanupWorker,
    createAccountExportWorker(ACCOUNT_EXPORT_PROJECTIONS),
    createBilingualRunWorker(SHAREPOINT_LINKED_WRITE_GATE),
    initDataExportWorker,
    initDocumentDeadlineScoutWorker,
    initDocumentDescriptionWorker,
    initDocumentNamingWorker,
    initDocumentReviewRunWorker,
    initDocumentTranslationRunWorker,
    initEntityDeletionCleanupWorker,
    initFactExtractionRunWorker,
    initLawSuggestionWorker,
    initListVerificationRunWorker,
    initNotificationEmailWorker,
    initPushDeliveryWorker,
    initRecordingTranscriptionRunWorker,
    initReportExportWorker,
    initSharepointWriteRunWorker,
    initSkillBlindTestWorker,
    initStyleSetPackageCleanupWorker,
    initTimerActivityWorker,
    initUploadedMailCorrespondenceWorker,
    initWorkflowWorkers,
  ]);
};
