import { Temporal } from "@stll/time";

import { runWithStatementCeiling } from "@/api/lib/db/statement-ceiling";
import { createBullMqDispatchTask } from "@/api/lib/scheduler/bullmq";
import {
  FLOW_RUN_TASK,
  RECONCILE_FLOW_SCHEDULES_TASK,
} from "@/api/lib/scheduler/flow-schedule-identity";
import {
  SWEEP_ACTION_COSTS_TASK,
  sweepActionCostRecords,
} from "@/api/lib/scheduler/tasks/action-cost-retention";
import {
  BACKFILL_AGENT_CLIENT_STORAGE_TASK,
  backfillAgentClientStorage,
} from "@/api/lib/scheduler/tasks/agent-client-storage-backfill";
import {
  CLEAN_AGENT_SKILL_ORIGINAL_OBJECTS_TASK,
  cleanAgentSkillOriginalObjects,
} from "@/api/lib/scheduler/tasks/agent-skill-original-cleanup";
import {
  BACKFILL_HEARTBEAT_TASK,
  emitBackfillHeartbeats,
} from "@/api/lib/scheduler/tasks/backfill-heartbeat";
import {
  RECONCILE_BILINGUAL_RUNS_TASK,
  reconcileBilingualRuns,
} from "@/api/lib/scheduler/tasks/bilingual-run-reconcile";
import {
  RECONCILE_BUFFER_INTENTS_TASK,
  reconcileBufferIntents,
} from "@/api/lib/scheduler/tasks/buffer-intent-reconciliation";
import {
  RECONCILE_ABSORPTION_HOLDS_TASK,
  reconcileAbsorptionHoldsTask,
} from "@/api/lib/scheduler/tasks/case-law-absorption-holds";
import {
  SEED_CASE_LAW_CALENDAR_COUNTS_TASK,
  seedCaseLawCalendarCountsTask,
} from "@/api/lib/scheduler/tasks/case-law-calendar-seed";
import {
  DRAIN_CASE_LAW_CITATION_HOST_REOPENS_TASK,
  drainCaseLawCitationHostReopensTask,
} from "@/api/lib/scheduler/tasks/case-law-citation-host-reopen-drain";
import {
  DRAIN_CASE_LAW_CITATION_KEY_REOPENS_TASK,
  drainCaseLawCitationKeyReopensTask,
} from "@/api/lib/scheduler/tasks/case-law-citation-key-reopen-drain";
import {
  RECONCILE_CASE_LAW_CORPUS_UPLOAD_INTENTS_TASK,
  reconcileCaseLawCorpusUploadIntentsTask,
} from "@/api/lib/scheduler/tasks/case-law-corpus-upload-cleanup";
import { REFRESH_CASE_LAW_COVERAGE_TASK } from "@/api/lib/scheduler/tasks/case-law-coverage-refresh";
import {
  RECONCILE_CASE_LAW_DECISION_IDENTIFIERS_TASK,
  reconcileCaseLawDecisionIdentifiersTask,
} from "@/api/lib/scheduler/tasks/case-law-decision-identifier-reconciliation";
import {
  REPORT_CASE_LAW_FRESHNESS_TASK,
  reportCaseLawFreshnessTask,
} from "@/api/lib/scheduler/tasks/case-law-freshness-report";
import {
  BACKFILL_CASE_LAW_LISTING_ONLY_TASK,
  createCaseLawListingOnlyBackfill,
} from "@/api/lib/scheduler/tasks/case-law-listing-only-backfill";
import {
  BACKFILL_CASE_LAW_PARSED_INPUT_STATE_TASK,
  createCaseLawParsedInputStateBackfill,
} from "@/api/lib/scheduler/tasks/case-law-parsed-input-state-backfill";
import {
  FOLD_CASE_LAW_POPULATION_COUNTS_TASK,
  foldCaseLawPopulationCountsTask,
} from "@/api/lib/scheduler/tasks/case-law-population-fold";
import {
  SEED_CASE_LAW_POPULATION_COUNTS_TASK,
  seedCaseLawPopulationCountsTask,
} from "@/api/lib/scheduler/tasks/case-law-population-seed";
import {
  BACKFILL_CASE_LAW_PROVISION_STATE_TASK,
  backfillCaseLawProvisionState,
} from "@/api/lib/scheduler/tasks/case-law-provision-state-backfill";
import {
  RECONCILE_CLAIMED_ERASURES_TASK,
  RECONCILE_PUBLISHER_REMOVALS_TASK,
} from "@/api/lib/scheduler/tasks/case-law-publisher-removals";
import {
  CENSUS_CASE_LAW_RAW_OBJECTS_TASK,
  censusCaseLawRawObjectsTask,
  RECONCILE_CASE_LAW_RAW_ROWS_TASK,
  RECONCILE_CASE_LAW_RAW_SWEEPS_TASK,
  reconcileCaseLawRawRowsTask,
  reconcileCaseLawRawSweepsTask,
} from "@/api/lib/scheduler/tasks/case-law-raw-storage";
import {
  BACKFILL_CASE_LAW_REDACTION_TOMBSTONES_TASK,
  backfillCaseLawRedactionTombstones,
} from "@/api/lib/scheduler/tasks/case-law-redaction-tombstone-backfill";
import {
  REOPEN_CASE_LAW_REFUSED_COPIES_TASK,
  reopenCaseLawRefusedCopiesTask,
} from "@/api/lib/scheduler/tasks/case-law-refused-copy-reopen";
import {
  RENDER_CASE_LAW_SITEMAP_SHARD_FILES_TASK,
  renderCaseLawSitemapShardFilesTask,
} from "@/api/lib/scheduler/tasks/case-law-sitemap-shard-files";
import {
  REFRESH_CASE_LAW_SITEMAP_SHARDS_TASK,
  refreshCaseLawSitemapShardsTask,
} from "@/api/lib/scheduler/tasks/case-law-sitemap-shard-refresh";
import {
  FOLD_CASE_LAW_SITEMAP_TOUCHES_TASK,
  foldCaseLawSitemapTouchesTask,
} from "@/api/lib/scheduler/tasks/case-law-sitemap-touch-fold";
import {
  REFRESH_CASE_LAW_SOURCE_ARRIVALS_TASK,
  refreshCaseLawSourceArrivalsTask,
} from "@/api/lib/scheduler/tasks/case-law-source-arrivals-refresh";
import {
  MIRROR_CASE_LAW_SOURCE_REDISTRIBUTION_TASK,
  mirrorCaseLawSourceRedistributionTask,
} from "@/api/lib/scheduler/tasks/case-law-source-redistribution-mirror";
import {
  SWEEP_CHAT_COMMAND_RECEIPTS_TASK,
  sweepChatCommandReceipts,
} from "@/api/lib/scheduler/tasks/chat-command-receipt-retention";
import {
  SEND_CHAT_LIMIT_REMINDERS_TASK,
  sendChatLimitReminders,
} from "@/api/lib/scheduler/tasks/chat-limit-reminders";
import {
  SWEEP_CHAT_RUN_LOGS_TASK,
  sweepChatRunLogs,
} from "@/api/lib/scheduler/tasks/chat-run-log-retention";
import {
  PURGE_CHAT_SECRETS_TASK,
  purgeChatSecrets,
} from "@/api/lib/scheduler/tasks/chat-secret-retention";
import {
  SWEEP_CHAT_SUBAGENT_RUNS_TASK,
  sweepChatSubagentRuns,
} from "@/api/lib/scheduler/tasks/chat-subagent-run-retention";
import {
  CHAT_THREAD_COMPACTOR_TASK,
  compactChatThreads,
} from "@/api/lib/scheduler/tasks/chat-thread-compactor";
import { REAP_OWNERLESS_CHAT_TURNS_TASK } from "@/api/lib/scheduler/tasks/chat-turn-reaper";
import {
  SWEEP_CONTACT_EXTRACTION_UPLOADS_TASK,
  sweepContactExtractionUploads,
} from "@/api/lib/scheduler/tasks/contact-extraction-upload-sweep";
import {
  PRUNE_CORPUS_CHANGE_LOG_TASK,
  pruneCorpusChangeLogTask,
} from "@/api/lib/scheduler/tasks/corpus-change-log-prune";
import {
  BACKFILL_CORPUS_INDEX_JOB_DETAIL_TASK,
  backfillCorpusIndexJobDetail,
} from "@/api/lib/scheduler/tasks/corpus-index-job-detail-backfill";
import {
  RETAIN_CORPUS_PROJECTION_INTENTS_TASK,
  retainCorpusProjectionIntentsTask,
} from "@/api/lib/scheduler/tasks/corpus-projection-intent-retention";
import {
  SWEEP_CORPUS_PROJECTION_REVISIONS_TASK,
  sweepCorpusProjectionRevisionsTask,
} from "@/api/lib/scheduler/tasks/corpus-projection-revision-sweep";
import {
  createMaintainDataExportsTask,
  type DataExportMaintenanceDependencies,
  MAINTAIN_DATA_EXPORTS_TASK,
  maintainDataExports,
} from "@/api/lib/scheduler/tasks/data-export-maintenance";
import {
  CHECK_DATA_INVARIANTS_TASK,
  checkDataInvariants,
} from "@/api/lib/scheduler/tasks/data-invariants";
import {
  EXPIRE_DESKTOP_EDIT_SESSIONS_TASK,
  expireDesktopEditSessionsTask,
} from "@/api/lib/scheduler/tasks/desktop-edit-session-expiry";
import {
  RECOVER_DOCUMENT_DEADLINE_SCOUTS_TASK,
  recoverDocumentDeadlineScouts,
} from "@/api/lib/scheduler/tasks/document-deadline-scout-recovery";
import {
  DISPATCH_NATIVE_EXTRACTION_TASK,
  dispatchNativeExtraction,
} from "@/api/lib/scheduler/tasks/document-processing-native-extraction";
import {
  DISPATCH_DOCUMENT_OCR_TASK,
  dispatchDocumentOcr,
} from "@/api/lib/scheduler/tasks/document-processing-ocr";
import {
  RECONCILE_DOCUMENT_REVIEW_RUNS_TASK,
  reconcileDocumentReviewRuns,
} from "@/api/lib/scheduler/tasks/document-review-run-reconcile";
import {
  RECEIVE_EMAIL_DELIVERABILITY_TASK,
  receiveEmailDeliverability,
} from "@/api/lib/scheduler/tasks/email-deliverability-receive";
import {
  SWEEP_FILE_COMPARISON_UPLOADS_TASK,
  sweepFileComparisonUploads,
} from "@/api/lib/scheduler/tasks/file-comparison-sweep";
import {
  REPAIR_FILE_DERIVATIVES_TASK,
  repairFileDerivatives,
} from "@/api/lib/scheduler/tasks/file-derivative-repair";
import { runScheduledFlow } from "@/api/lib/scheduler/tasks/flow-run";
import {
  RECONCILE_FLOW_RUN_ORPHANS_TASK,
  reconcileFlowRunOrphans,
} from "@/api/lib/scheduler/tasks/flow-run-orphan-reconcile";
import { reconcileFlowSchedules } from "@/api/lib/scheduler/tasks/flow-schedule-reconcile";
import {
  BACKFILL_HELD_UPLOADS_TASK,
  createHeldUploadBackfill,
} from "@/api/lib/scheduler/tasks/held-upload-backfill";
import {
  ERASE_HOSTED_CUSTOMERS_TASK,
  eraseHostedCustomers,
  runHostedCustomerErasures,
} from "@/api/lib/scheduler/tasks/hosted-customer-erasure";
import {
  REDACT_HOSTED_USAGE_WEBHOOK_EVENTS_TASK,
  redactHostedUsageWebhookEvents,
} from "@/api/lib/scheduler/tasks/hosted-usage-webhook-retention";
import {
  RECEIVE_INBOUND_MAIL_TASK,
  receiveInboundMail,
} from "@/api/lib/scheduler/tasks/inbound-mail-receive";
import {
  INFO_SOUD_SYNC_TRACKED_CASES_TASK,
  syncInfoSoudTrackedCases,
} from "@/api/lib/scheduler/tasks/infosoud";
import {
  DELETE_KEPT_TRANSCRIPTS_TASK,
  deleteKeptTranscripts,
} from "@/api/lib/scheduler/tasks/kept-transcript-deletion";
import {
  BACKFILL_LEGISLATION_EXPRESSION_IDS_TASK,
  backfillLegislationExpressionIds,
} from "@/api/lib/scheduler/tasks/legislation-expression-id-backfill";
import {
  REFRESH_LEGISLATION_FACETS_TASK,
  refreshLegislationFacetsTask,
} from "@/api/lib/scheduler/tasks/legislation-facet-refresh";
import {
  RECOUNT_LIBRARY_USAGE_TASK,
  recountLibraryUsage,
} from "@/api/lib/scheduler/tasks/library-usage-recount";
import {
  RECONCILE_LIST_VERIFICATION_RUNS_TASK,
  reconcileListVerificationRuns,
} from "@/api/lib/scheduler/tasks/list-verification-run-reconcile";
import {
  FINISH_MATTER_DELETIONS_TASK,
  finishMatterDeletions,
} from "@/api/lib/scheduler/tasks/matter-deletion-finish";
import {
  curateAiMemories,
  MEMORY_CURATOR_TASK,
} from "@/api/lib/scheduler/tasks/memory-curator";
import {
  extractMemoriesFromCompactions,
  MEMORY_EXTRACTOR_TASK,
} from "@/api/lib/scheduler/tasks/memory-extractor";
import {
  RECORD_MISSING_ORGANIZATION_ACCESS_STATES_TASK,
  recordMissingOrganizationAccessStatesTask,
} from "@/api/lib/scheduler/tasks/organization-access-state-reconcile";
import {
  RECONCILE_ORGANIZATION_FILE_RESERVATIONS_TASK,
  reconcileOrganizationFileReservations,
} from "@/api/lib/scheduler/tasks/organization-file-reservation-reconcile";
import {
  RUN_OWED_WORK_TASK,
  runOwedWorkTask,
} from "@/api/lib/scheduler/tasks/owed-work";
import {
  REFRESH_REFERENCE_RATES_TASK,
  refreshReferenceRatesTask,
} from "@/api/lib/scheduler/tasks/reference-rates-refresh";
import {
  SWEEP_REGISTRATIONS_TASK,
  sweepRegistrationRecords,
} from "@/api/lib/scheduler/tasks/registration-retention";
import {
  RECONCILE_REPORT_EXPORTS_TASK,
  reconcileReportExports,
} from "@/api/lib/scheduler/tasks/report-export-reconcile";
import {
  createSweepRequestReceiptsTask,
  type RequestReceiptRetentionDependencies,
  SWEEP_REQUEST_RECEIPTS_TASK,
} from "@/api/lib/scheduler/tasks/request-receipt-retention";
import {
  RESET_REVIEW_ORGANIZATION_TASK,
  resetReviewOrganizationTask,
} from "@/api/lib/scheduler/tasks/review-organization-reset";
import {
  DRAIN_SANCTIONS_MONITORING_TASK,
  drainSanctionsMonitoringTask,
} from "@/api/lib/scheduler/tasks/sanctions-monitoring";
import {
  BACKFILL_SANCTIONS_MONITORING_TASK,
  backfillSanctionsMonitoringTask,
} from "@/api/lib/scheduler/tasks/sanctions-monitoring-backfill";
import {
  REFRESH_SANCTIONS_SOURCES_TASK,
  refreshSanctionsSourcesTask,
} from "@/api/lib/scheduler/tasks/sanctions-refresh";
import {
  AUDIT_SCHEDULER_PAUSES_TASK,
  auditSchedulerPauses,
} from "@/api/lib/scheduler/tasks/scheduler-pause-audit";
import {
  REPAIR_CHAT_SEARCH_INDEX_TASK,
  repairChatSearchIndex,
} from "@/api/lib/scheduler/tasks/search-chat-index";
import {
  REPAIR_SEARCH_PROJECTIONS_TASK,
  repairSearchProjections,
} from "@/api/lib/scheduler/tasks/search-projection-repair";
import {
  REPAIR_SEARCH_SEMANTIC_TIMESTAMPS_TASK,
  repairSearchSemanticTimestampsTask,
} from "@/api/lib/scheduler/tasks/search-semantic-timestamps";
import {
  pollSharepointLinks,
  SHAREPOINT_SYNC_POLL_TASK,
} from "@/api/lib/scheduler/tasks/sharepoint-sync-poll";
import {
  RECONCILE_SHAREPOINT_WRITE_RUNS_TASK,
  reconcileSharepointWriteRuns,
} from "@/api/lib/scheduler/tasks/sharepoint-write-run-reconcile";
import {
  RECONCILE_SKILL_BLIND_TESTS_TASK,
  reconcileSkillBlindTests,
} from "@/api/lib/scheduler/tasks/skill-blind-test-reconcile";
import {
  SWEEP_SKILL_BLIND_TESTS_TASK,
  sweepSkillBlindTests,
} from "@/api/lib/scheduler/tasks/skill-blind-test-retention";
import {
  runSkillLawWatch,
  SKILL_LAW_WATCH_TASK,
} from "@/api/lib/scheduler/tasks/skill-law-watch";
import { SYNC_SOFT_LAW_TASK } from "@/api/lib/scheduler/tasks/soft-law-sync";
import {
  REFRESH_STATUTE_SITEMAP_SHARDS_TASK,
  refreshStatuteSitemapShardsTask,
} from "@/api/lib/scheduler/tasks/statute-sitemap-shard-refresh";
import {
  RECONCILE_STYLE_SET_PACKAGE_CLEANUPS_TASK,
  reconcileStyleSetPackageCleanups,
} from "@/api/lib/scheduler/tasks/style-set-package-cleanup-reconcile";
import {
  PURGE_SYSTEM_AUDIT_RUNS_TASK,
  purgeSystemAuditRunsTask,
} from "@/api/lib/scheduler/tasks/system-audit-retention";
import {
  CLEAN_TEMPLATE_DELETION_OBJECTS_TASK,
  cleanTemplateDeletionObjects,
} from "@/api/lib/scheduler/tasks/template-deletion-cleanup";
import {
  RECONCILE_USAGE_POLICY_SEEDS_TASK,
  reconcileUsagePolicySeedsTask,
} from "@/api/lib/scheduler/tasks/usage-policy-seed-reconcile";
import {
  runWorkAttentionScoutTask,
  WORK_ATTENTION_SCOUT_TASK,
} from "@/api/lib/scheduler/tasks/work-attention-scout";
import {
  BACKFILL_WORK_OBLIGATIONS_TASK,
  backfillWorkObligations,
} from "@/api/lib/scheduler/tasks/work-obligation-backfill";
import type {
  SchedulerTask,
  SchedulerTaskContext,
  SchedulerTaskRegistry,
} from "@/api/lib/scheduler/types";

const noopTask: SchedulerTask = ({ logger }) => {
  logger.debug("scheduler.noop");
};

const SCHEDULER_TASKS = {
  [ERASE_HOSTED_CUSTOMERS_TASK]: eraseHostedCustomers,
  [RECONCILE_USAGE_POLICY_SEEDS_TASK]: reconcileUsagePolicySeedsTask,
  [DELETE_KEPT_TRANSCRIPTS_TASK]: deleteKeptTranscripts,
  [RECOUNT_LIBRARY_USAGE_TASK]: recountLibraryUsage,
  [FINISH_MATTER_DELETIONS_TASK]: finishMatterDeletions,
  [RECONCILE_ABSORPTION_HOLDS_TASK]: reconcileAbsorptionHoldsTask,
  [AUDIT_SCHEDULER_PAUSES_TASK]: auditSchedulerPauses,
  [REDACT_HOSTED_USAGE_WEBHOOK_EVENTS_TASK]: redactHostedUsageWebhookEvents,
  [BACKFILL_AGENT_CLIENT_STORAGE_TASK]: backfillAgentClientStorage,
  [BACKFILL_HEARTBEAT_TASK]: emitBackfillHeartbeats,
  [CHECK_DATA_INVARIANTS_TASK]: checkDataInvariants,
  "scheduler.noop": noopTask,
  "scheduler.dispatchBullMq": createBullMqDispatchTask(),
  [INFO_SOUD_SYNC_TRACKED_CASES_TASK]: syncInfoSoudTrackedCases,
  [BACKFILL_SANCTIONS_MONITORING_TASK]: backfillSanctionsMonitoringTask,
  [DRAIN_SANCTIONS_MONITORING_TASK]: drainSanctionsMonitoringTask,
  [RECEIVE_EMAIL_DELIVERABILITY_TASK]: receiveEmailDeliverability,
  [RECEIVE_INBOUND_MAIL_TASK]: receiveInboundMail,
  [REFRESH_SANCTIONS_SOURCES_TASK]: refreshSanctionsSourcesTask,
  [REFRESH_REFERENCE_RATES_TASK]: refreshReferenceRatesTask,
  [SEND_CHAT_LIMIT_REMINDERS_TASK]: sendChatLimitReminders,
  [EXPIRE_DESKTOP_EDIT_SESSIONS_TASK]: expireDesktopEditSessionsTask,
  [DISPATCH_DOCUMENT_OCR_TASK]: dispatchDocumentOcr,
  [DISPATCH_NATIVE_EXTRACTION_TASK]: dispatchNativeExtraction,
  [FLOW_RUN_TASK]: runScheduledFlow,
  [BACKFILL_CASE_LAW_REDACTION_TOMBSTONES_TASK]:
    backfillCaseLawRedactionTombstones,
  [BACKFILL_CASE_LAW_PROVISION_STATE_TASK]: backfillCaseLawProvisionState,
  [BACKFILL_CORPUS_INDEX_JOB_DETAIL_TASK]: backfillCorpusIndexJobDetail,
  [RECONCILE_CASE_LAW_CORPUS_UPLOAD_INTENTS_TASK]:
    reconcileCaseLawCorpusUploadIntentsTask,
  [RECONCILE_CASE_LAW_RAW_SWEEPS_TASK]: reconcileCaseLawRawSweepsTask,
  [RECONCILE_CASE_LAW_RAW_ROWS_TASK]: reconcileCaseLawRawRowsTask,
  [CENSUS_CASE_LAW_RAW_OBJECTS_TASK]: censusCaseLawRawObjectsTask,
  [REFRESH_CASE_LAW_SITEMAP_SHARDS_TASK]: refreshCaseLawSitemapShardsTask,
  [FOLD_CASE_LAW_SITEMAP_TOUCHES_TASK]: foldCaseLawSitemapTouchesTask,
  [REOPEN_CASE_LAW_REFUSED_COPIES_TASK]: reopenCaseLawRefusedCopiesTask,
  [RENDER_CASE_LAW_SITEMAP_SHARD_FILES_TASK]:
    renderCaseLawSitemapShardFilesTask,
  [FOLD_CASE_LAW_POPULATION_COUNTS_TASK]: foldCaseLawPopulationCountsTask,
  [SWEEP_CORPUS_PROJECTION_REVISIONS_TASK]: sweepCorpusProjectionRevisionsTask,
  [PRUNE_CORPUS_CHANGE_LOG_TASK]: pruneCorpusChangeLogTask,
  [RETAIN_CORPUS_PROJECTION_INTENTS_TASK]: retainCorpusProjectionIntentsTask,
  [SEED_CASE_LAW_POPULATION_COUNTS_TASK]: seedCaseLawPopulationCountsTask,
  [MIRROR_CASE_LAW_SOURCE_REDISTRIBUTION_TASK]:
    mirrorCaseLawSourceRedistributionTask,
  [SEED_CASE_LAW_CALENDAR_COUNTS_TASK]: seedCaseLawCalendarCountsTask,
  [DRAIN_CASE_LAW_CITATION_HOST_REOPENS_TASK]:
    drainCaseLawCitationHostReopensTask,
  [DRAIN_CASE_LAW_CITATION_KEY_REOPENS_TASK]:
    drainCaseLawCitationKeyReopensTask,
  [REPORT_CASE_LAW_FRESHNESS_TASK]: reportCaseLawFreshnessTask,
  [RECONCILE_CASE_LAW_DECISION_IDENTIFIERS_TASK]:
    reconcileCaseLawDecisionIdentifiersTask,
  [REFRESH_CASE_LAW_SOURCE_ARRIVALS_TASK]: refreshCaseLawSourceArrivalsTask,
  [REFRESH_LEGISLATION_FACETS_TASK]: refreshLegislationFacetsTask,
  [REFRESH_STATUTE_SITEMAP_SHARDS_TASK]: refreshStatuteSitemapShardsTask,
  [RECONCILE_BUFFER_INTENTS_TASK]: reconcileBufferIntents,
  [SWEEP_CONTACT_EXTRACTION_UPLOADS_TASK]: sweepContactExtractionUploads,
  [SWEEP_FILE_COMPARISON_UPLOADS_TASK]: sweepFileComparisonUploads,
  [REPAIR_CHAT_SEARCH_INDEX_TASK]: repairChatSearchIndex,
  [REPAIR_SEARCH_PROJECTIONS_TASK]: repairSearchProjections,
  [CHAT_THREAD_COMPACTOR_TASK]: compactChatThreads,
  [SWEEP_CHAT_COMMAND_RECEIPTS_TASK]: sweepChatCommandReceipts,
  [SWEEP_CHAT_RUN_LOGS_TASK]: sweepChatRunLogs,
  [SWEEP_CHAT_SUBAGENT_RUNS_TASK]: sweepChatSubagentRuns,
  [PURGE_CHAT_SECRETS_TASK]: purgeChatSecrets,
  [SWEEP_ACTION_COSTS_TASK]: sweepActionCostRecords,
  [SWEEP_REGISTRATIONS_TASK]: sweepRegistrationRecords,
  [PURGE_SYSTEM_AUDIT_RUNS_TASK]: purgeSystemAuditRunsTask,
  [BACKFILL_WORK_OBLIGATIONS_TASK]: backfillWorkObligations,
  [BACKFILL_HELD_UPLOADS_TASK]: createHeldUploadBackfill({
    clock: () => Temporal.Now.instant().epochMilliseconds,
  }),
  [BACKFILL_CASE_LAW_LISTING_ONLY_TASK]: createCaseLawListingOnlyBackfill({
    clock: () => Temporal.Now.instant().epochMilliseconds,
  }),
  [BACKFILL_CASE_LAW_PARSED_INPUT_STATE_TASK]:
    createCaseLawParsedInputStateBackfill({
      clock: () => Temporal.Now.instant().epochMilliseconds,
    }),
  [BACKFILL_LEGISLATION_EXPRESSION_IDS_TASK]: backfillLegislationExpressionIds,
  [SKILL_LAW_WATCH_TASK]: runSkillLawWatch,
  [WORK_ATTENTION_SCOUT_TASK]: runWorkAttentionScoutTask,
  [REPAIR_SEARCH_SEMANTIC_TIMESTAMPS_TASK]: repairSearchSemanticTimestampsTask,
  [MEMORY_CURATOR_TASK]: curateAiMemories,
  [MEMORY_EXTRACTOR_TASK]: extractMemoriesFromCompactions,
  [SHAREPOINT_SYNC_POLL_TASK]: pollSharepointLinks,
  [RECONCILE_SHAREPOINT_WRITE_RUNS_TASK]: reconcileSharepointWriteRuns,
  [RECORD_MISSING_ORGANIZATION_ACCESS_STATES_TASK]:
    recordMissingOrganizationAccessStatesTask,
  [RECONCILE_ORGANIZATION_FILE_RESERVATIONS_TASK]:
    reconcileOrganizationFileReservations,
  // Ungated: its time-billing sample data admits itself on the feature.
  [RESET_REVIEW_ORGANIZATION_TASK]: resetReviewOrganizationTask,
  [CLEAN_TEMPLATE_DELETION_OBJECTS_TASK]: cleanTemplateDeletionObjects,
  [CLEAN_AGENT_SKILL_ORIGINAL_OBJECTS_TASK]: cleanAgentSkillOriginalObjects,
  [REPAIR_FILE_DERIVATIVES_TASK]: repairFileDerivatives,
  [RUN_OWED_WORK_TASK]: runOwedWorkTask,
  [RECONCILE_FLOW_RUN_ORPHANS_TASK]: reconcileFlowRunOrphans,
  [RECONCILE_FLOW_SCHEDULES_TASK]: reconcileFlowSchedules,
  [RECONCILE_SKILL_BLIND_TESTS_TASK]: reconcileSkillBlindTests,
  [SWEEP_SKILL_BLIND_TESTS_TASK]: sweepSkillBlindTests,
  [RECONCILE_DOCUMENT_REVIEW_RUNS_TASK]: reconcileDocumentReviewRuns,
  [RECONCILE_LIST_VERIFICATION_RUNS_TASK]: {
    featureId: "list-verification",
    task: reconcileListVerificationRuns,
  },
  [RECONCILE_BILINGUAL_RUNS_TASK]: reconcileBilingualRuns,
  [RECONCILE_STYLE_SET_PACKAGE_CLEANUPS_TASK]: reconcileStyleSetPackageCleanups,
  [RECONCILE_REPORT_EXPORTS_TASK]: reconcileReportExports,
  [MAINTAIN_DATA_EXPORTS_TASK]: maintainDataExports,
  [RECOVER_DOCUMENT_DEADLINE_SCOUTS_TASK]: recoverDocumentDeadlineScouts,
} as const satisfies Record<
  string,
  SchedulerTask | { featureId: string; task: SchedulerTask }
>;

type SchedulerTaskRegistryOptions = {
  hostedCustomerErasureDependencies?: Parameters<
    typeof runHostedCustomerErasures
  >[1];
  resetReviewOrganization?: SchedulerTask;
  dataExportMaintenance?: DataExportMaintenanceDependencies;
  requestReceiptRetention?: RequestReceiptRetentionDependencies;
};

/*
 * Tasks whose work lives in a handler slice, or needs a capability of the
 * process, arrive built: the composition root makes them, so scheduler code
 * keeps its dependencies pointing from handlers to lib.
 */
type ComposedSchedulerTasks = {
  reapOwnerlessChatTurns: SchedulerTask;
  refreshCaseLawCoverage: SchedulerTask;
  syncSoftLaw: SchedulerTask;
  reconcilePublisherRemovals: SchedulerTask;
  reconcileClaimedErasures: SchedulerTask;
};

const schedulerTasks = (
  composed: ComposedSchedulerTasks,
  options: SchedulerTaskRegistryOptions = {},
) => ({
  ...SCHEDULER_TASKS,
  [MAINTAIN_DATA_EXPORTS_TASK]: createMaintainDataExportsTask(
    options.dataExportMaintenance,
  ),
  [SWEEP_REQUEST_RECEIPTS_TASK]: createSweepRequestReceiptsTask(
    options.requestReceiptRetention,
  ),
  [REAP_OWNERLESS_CHAT_TURNS_TASK]: composed.reapOwnerlessChatTurns,
  [REFRESH_CASE_LAW_COVERAGE_TASK]: composed.refreshCaseLawCoverage,
  [SYNC_SOFT_LAW_TASK]: composed.syncSoftLaw,
  [RECONCILE_PUBLISHER_REMOVALS_TASK]: composed.reconcilePublisherRemovals,
  [RECONCILE_CLAIMED_ERASURES_TASK]: composed.reconcileClaimedErasures,
});

export type RegisteredSchedulerTaskName = keyof ReturnType<
  typeof schedulerTasks
>;

/**
 * Every task name this build can execute, as data. Removing one moves its name
 * to `RETIRED_SCHEDULER_TASK_NAMES`, which job registration retires.
 */
export const REGISTERED_SCHEDULER_TASK_NAMES: ReadonlySet<string> = new Set(
  Object.keys(
    schedulerTasks({
      reapOwnerlessChatTurns: noopTask,
      refreshCaseLawCoverage: noopTask,
      syncSoftLaw: noopTask,
      reconcilePublisherRemovals: noopTask,
      reconcileClaimedErasures: noopTask,
    }),
  ),
);

export const createSchedulerTaskRegistry = (
  composed: ComposedSchedulerTasks,
  options: SchedulerTaskRegistryOptions = {},
): SchedulerTaskRegistry =>
  new Map(
    Object.entries(schedulerTasks(composed, options)).map(
      ([name, registered]) => {
        const entry =
          name === RESET_REVIEW_ORGANIZATION_TASK
            ? (options.resetReviewOrganization ?? registered)
            : registered;
        return [
          name,
          async (context: SchedulerTaskContext) =>
            runWithStatementCeiling({
              kind: "scheduler",
              key: name,
              run: async () => {
                const task = typeof entry === "function" ? entry : entry.task;
                if (
                  name === ERASE_HOSTED_CUSTOMERS_TASK &&
                  options.hostedCustomerErasureDependencies !== undefined
                ) {
                  await runHostedCustomerErasures(
                    context,
                    options.hostedCustomerErasureDependencies,
                  );
                  return undefined;
                }
                const outcome = await task(context);
                if (outcome === undefined) {
                  return undefined;
                }
                return outcome;
              },
            }),
        ];
      },
    ),
  );
