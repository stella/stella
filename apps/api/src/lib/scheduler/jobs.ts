import { panic } from "better-result";
import { and, eq, gt, inArray, or, sql } from "drizzle-orm";

import { STATUTE_SITEMAP_REFRESH_INTERVAL_MS } from "@stll/api-contract/public-sitemap-budget";
import { DAY_IN_MS } from "@stll/time";

import { rootDb } from "@/api/db/root";
import type { Transaction } from "@/api/db/root";
import type { SchedulerPayload, SchedulerSchedule } from "@/api/db/schema";
import { schedulerJobs } from "@/api/db/schema";
import { env } from "@/api/env";
import { envBase } from "@/api/env-base";
import { CASE_LAW_COVERAGE_REFRESH_INTERVAL_MS } from "@/api/lib/case-law/coverage-refresh-interval";
import { SOURCE_ARRIVALS_REFRESH_INTERVAL_MS } from "@/api/lib/case-law/source-arrivals-window";
import type { AggregateIdentities } from "@/api/lib/db/aggregate-lock-entries/identities.gen";
import type { ScheduledJobReads } from "@/api/lib/db/read-budgets";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
import { resolveEmailEvents } from "@/api/lib/email/deliverability-config";
import { resolveInboundMailReceiving } from "@/api/lib/email/inbound/receiving-config";
import { isFeatureDeployed } from "@/api/lib/feature-access/deployment";
import {
  AI_MEMORY_FEATURE_ID,
  FEATURE_REGISTRY,
} from "@/api/lib/feature-access/registry";
import { LEGISLATION_FACET_REFRESH_INTERVAL_MS } from "@/api/lib/legal-search/legislation-facet-refresh-interval";
import { logger } from "@/api/lib/observability/logger";
import { readReviewOrganizationConfig } from "@/api/lib/review-organization/config";
import {
  SCHEDULER_BACKFILL_IDS,
  SCHEDULER_REPAIR_BACKFILL_IDS,
} from "@/api/lib/scheduler/backfill-config";
import { RECONCILE_FLOW_SCHEDULES_TASK } from "@/api/lib/scheduler/flow-schedule-identity";
import { reconcileFlowSchedule } from "@/api/lib/scheduler/reconcile-flow-schedule";
import type { RegisteredSchedulerTaskName } from "@/api/lib/scheduler/registry";
import { RETIRED_SCHEDULER_TASK_NAMES } from "@/api/lib/scheduler/retired-tasks";
import type { RetiredSchedulerTaskName } from "@/api/lib/scheduler/retired-tasks";
import { computeNextRunAt, sameSchedule } from "@/api/lib/scheduler/schedule";
import { SWEEP_ACTION_COSTS_TASK } from "@/api/lib/scheduler/tasks/action-cost-retention";
import { BACKFILL_AGENT_CLIENT_STORAGE_TASK } from "@/api/lib/scheduler/tasks/agent-client-storage-backfill";
import { CLEAN_AGENT_SKILL_ORIGINAL_OBJECTS_TASK } from "@/api/lib/scheduler/tasks/agent-skill-original-cleanup";
import { BACKFILL_HEARTBEAT_TASK } from "@/api/lib/scheduler/tasks/backfill-heartbeat";
import { RECONCILE_BILINGUAL_RUNS_TASK } from "@/api/lib/scheduler/tasks/bilingual-run-reconcile";
import { RECONCILE_BUFFER_INTENTS_TASK } from "@/api/lib/scheduler/tasks/buffer-intent-reconciliation";
import { RECONCILE_ABSORPTION_HOLDS_TASK } from "@/api/lib/scheduler/tasks/case-law-absorption-holds";
import { SEED_CASE_LAW_CALENDAR_COUNTS_TASK } from "@/api/lib/scheduler/tasks/case-law-calendar-seed";
import { DRAIN_CASE_LAW_CITATION_HOST_REOPENS_TASK } from "@/api/lib/scheduler/tasks/case-law-citation-host-reopen-drain";
import { DRAIN_CASE_LAW_CITATION_KEY_REOPENS_TASK } from "@/api/lib/scheduler/tasks/case-law-citation-key-reopen-drain";
import { RECONCILE_CASE_LAW_CORPUS_UPLOAD_INTENTS_TASK } from "@/api/lib/scheduler/tasks/case-law-corpus-upload-cleanup";
import { REFRESH_CASE_LAW_COVERAGE_TASK } from "@/api/lib/scheduler/tasks/case-law-coverage-refresh";
import { RECONCILE_CASE_LAW_DECISION_IDENTIFIERS_TASK } from "@/api/lib/scheduler/tasks/case-law-decision-identifier-reconciliation";
import { REPORT_CASE_LAW_FRESHNESS_TASK } from "@/api/lib/scheduler/tasks/case-law-freshness-report";
import { BACKFILL_CASE_LAW_LISTING_ONLY_TASK } from "@/api/lib/scheduler/tasks/case-law-listing-only-backfill";
import { CASE_LAW_LISTING_ONLY_BACKFILL_JOB_ID } from "@/api/lib/scheduler/tasks/case-law-listing-only-backfill-job";
import { BACKFILL_CASE_LAW_PARSED_INPUT_STATE_TASK } from "@/api/lib/scheduler/tasks/case-law-parsed-input-state-backfill";
import { FOLD_CASE_LAW_POPULATION_COUNTS_TASK } from "@/api/lib/scheduler/tasks/case-law-population-fold";
import { SEED_CASE_LAW_POPULATION_COUNTS_TASK } from "@/api/lib/scheduler/tasks/case-law-population-seed";
import { BACKFILL_CASE_LAW_PROVISION_STATE_TASK } from "@/api/lib/scheduler/tasks/case-law-provision-state-backfill";
import { RECONCILE_CLAIMED_ERASURES_TASK } from "@/api/lib/scheduler/tasks/case-law-publisher-removals";
import {
  CENSUS_CASE_LAW_RAW_OBJECTS_TASK,
  RECONCILE_CASE_LAW_RAW_ROWS_TASK,
  RECONCILE_CASE_LAW_RAW_SWEEPS_TASK,
} from "@/api/lib/scheduler/tasks/case-law-raw-storage";
import { BACKFILL_CASE_LAW_REDACTION_TOMBSTONES_TASK } from "@/api/lib/scheduler/tasks/case-law-redaction-tombstone-backfill";
import { REDACTION_TOMBSTONE_BACKFILL_JOB_ID } from "@/api/lib/scheduler/tasks/case-law-redaction-tombstone-backfill-job";
import { REOPEN_CASE_LAW_REFUSED_COPIES_TASK } from "@/api/lib/scheduler/tasks/case-law-refused-copy-reopen";
import { RENDER_CASE_LAW_SITEMAP_SHARD_FILES_TASK } from "@/api/lib/scheduler/tasks/case-law-sitemap-shard-files";
import { REFRESH_CASE_LAW_SITEMAP_SHARDS_TASK } from "@/api/lib/scheduler/tasks/case-law-sitemap-shard-refresh";
import { FOLD_CASE_LAW_SITEMAP_TOUCHES_TASK } from "@/api/lib/scheduler/tasks/case-law-sitemap-touch-fold";
import { REFRESH_CASE_LAW_SOURCE_ARRIVALS_TASK } from "@/api/lib/scheduler/tasks/case-law-source-arrivals-refresh";
import { MIRROR_CASE_LAW_SOURCE_REDISTRIBUTION_TASK } from "@/api/lib/scheduler/tasks/case-law-source-redistribution-mirror";
import { SWEEP_CHAT_COMMAND_RECEIPTS_TASK } from "@/api/lib/scheduler/tasks/chat-command-receipt-retention";
import { SEND_CHAT_LIMIT_REMINDERS_TASK } from "@/api/lib/scheduler/tasks/chat-limit-reminders";
import { SWEEP_CHAT_RUN_LOGS_TASK } from "@/api/lib/scheduler/tasks/chat-run-log-retention";
import { PURGE_CHAT_SECRETS_TASK } from "@/api/lib/scheduler/tasks/chat-secret-retention";
import { SWEEP_CHAT_SUBAGENT_RUNS_TASK } from "@/api/lib/scheduler/tasks/chat-subagent-run-retention";
import { CHAT_THREAD_COMPACTOR_TASK } from "@/api/lib/scheduler/tasks/chat-thread-compactor";
import { REAP_OWNERLESS_CHAT_TURNS_TASK } from "@/api/lib/scheduler/tasks/chat-turn-reaper";
import { SWEEP_CONTACT_EXTRACTION_UPLOADS_TASK } from "@/api/lib/scheduler/tasks/contact-extraction-upload-sweep";
import { PRUNE_CORPUS_CHANGE_LOG_TASK } from "@/api/lib/scheduler/tasks/corpus-change-log-prune";
import { BACKFILL_CORPUS_INDEX_JOB_DETAIL_TASK } from "@/api/lib/scheduler/tasks/corpus-index-job-detail-backfill";
import { RETAIN_CORPUS_PROJECTION_INTENTS_TASK } from "@/api/lib/scheduler/tasks/corpus-projection-intent-retention";
import { SWEEP_CORPUS_PROJECTION_REVISIONS_TASK } from "@/api/lib/scheduler/tasks/corpus-projection-revision-sweep";
import { MAINTAIN_DATA_EXPORTS_TASK } from "@/api/lib/scheduler/tasks/data-export-maintenance";
import { CHECK_DATA_INVARIANTS_TASK } from "@/api/lib/scheduler/tasks/data-invariants";
import { EXPIRE_DESKTOP_EDIT_SESSIONS_TASK } from "@/api/lib/scheduler/tasks/desktop-edit-session-expiry";
import { RECOVER_DOCUMENT_DEADLINE_SCOUTS_TASK } from "@/api/lib/scheduler/tasks/document-deadline-scout-recovery";
import { DISPATCH_NATIVE_EXTRACTION_TASK } from "@/api/lib/scheduler/tasks/document-processing-native-extraction";
import { DISPATCH_DOCUMENT_OCR_TASK } from "@/api/lib/scheduler/tasks/document-processing-ocr";
import { RECONCILE_DOCUMENT_REVIEW_RUNS_TASK } from "@/api/lib/scheduler/tasks/document-review-run-reconcile";
import { RECEIVE_EMAIL_DELIVERABILITY_TASK } from "@/api/lib/scheduler/tasks/email-deliverability-receive";
import { SWEEP_FILE_COMPARISON_UPLOADS_TASK } from "@/api/lib/scheduler/tasks/file-comparison-sweep";
import { REPAIR_FILE_DERIVATIVES_TASK } from "@/api/lib/scheduler/tasks/file-derivative-repair";
import { RECONCILE_FLOW_RUN_ORPHANS_TASK } from "@/api/lib/scheduler/tasks/flow-run-orphan-reconcile";
import {
  BACKFILL_HELD_UPLOADS_TASK,
  HELD_UPLOAD_BACKFILL_DELAY_MS,
} from "@/api/lib/scheduler/tasks/held-upload-backfill";
import { ERASE_HOSTED_CUSTOMERS_TASK } from "@/api/lib/scheduler/tasks/hosted-customer-erasure";
import { REDACT_HOSTED_USAGE_WEBHOOK_EVENTS_TASK } from "@/api/lib/scheduler/tasks/hosted-usage-webhook-retention";
import { RECEIVE_INBOUND_MAIL_TASK } from "@/api/lib/scheduler/tasks/inbound-mail-receive";
import { INFO_SOUD_SYNC_TRACKED_CASES_TASK } from "@/api/lib/scheduler/tasks/infosoud";
import { DELETE_KEPT_TRANSCRIPTS_TASK } from "@/api/lib/scheduler/tasks/kept-transcript-deletion";
import { BACKFILL_LEGISLATION_EXPRESSION_IDS_TASK } from "@/api/lib/scheduler/tasks/legislation-expression-id-backfill";
import { REFRESH_LEGISLATION_FACETS_TASK } from "@/api/lib/scheduler/tasks/legislation-facet-refresh";
import { RECOUNT_LIBRARY_USAGE_TASK } from "@/api/lib/scheduler/tasks/library-usage-recount";
import { RECONCILE_LIST_VERIFICATION_RUNS_TASK } from "@/api/lib/scheduler/tasks/list-verification-run-reconcile";
import { FINISH_MATTER_DELETIONS_TASK } from "@/api/lib/scheduler/tasks/matter-deletion-finish";
import { MEMORY_CURATOR_TASK } from "@/api/lib/scheduler/tasks/memory-curator";
import { MEMORY_EXTRACTOR_TASK } from "@/api/lib/scheduler/tasks/memory-extractor";
import { RECORD_MISSING_ORGANIZATION_ACCESS_STATES_TASK } from "@/api/lib/scheduler/tasks/organization-access-state-reconcile";
import { RECONCILE_ORGANIZATION_FILE_RESERVATIONS_TASK } from "@/api/lib/scheduler/tasks/organization-file-reservation-reconcile";
import { RUN_OWED_WORK_TASK } from "@/api/lib/scheduler/tasks/owed-work";
import { REFRESH_REFERENCE_RATES_TASK } from "@/api/lib/scheduler/tasks/reference-rates-refresh";
import { SWEEP_REGISTRATIONS_TASK } from "@/api/lib/scheduler/tasks/registration-retention";
import { RECONCILE_REPORT_EXPORTS_TASK } from "@/api/lib/scheduler/tasks/report-export-reconcile";
import { SWEEP_REQUEST_RECEIPTS_TASK } from "@/api/lib/scheduler/tasks/request-receipt-retention";
import { RESET_REVIEW_ORGANIZATION_TASK } from "@/api/lib/scheduler/tasks/review-organization-reset";
import { DRAIN_SANCTIONS_MONITORING_TASK } from "@/api/lib/scheduler/tasks/sanctions-monitoring";
import { BACKFILL_SANCTIONS_MONITORING_TASK } from "@/api/lib/scheduler/tasks/sanctions-monitoring-backfill";
import { REFRESH_SANCTIONS_SOURCES_TASK } from "@/api/lib/scheduler/tasks/sanctions-refresh";
import { AUDIT_SCHEDULER_PAUSES_TASK } from "@/api/lib/scheduler/tasks/scheduler-pause-audit";
import { REPAIR_CHAT_SEARCH_INDEX_TASK } from "@/api/lib/scheduler/tasks/search-chat-index";
import { REPAIR_SEARCH_PROJECTIONS_TASK } from "@/api/lib/scheduler/tasks/search-projection-repair";
import { REPAIR_SEARCH_SEMANTIC_TIMESTAMPS_TASK } from "@/api/lib/scheduler/tasks/search-semantic-timestamps";
import {
  SHAREPOINT_SYNC_POLL,
  SHAREPOINT_SYNC_POLL_TASK,
} from "@/api/lib/scheduler/tasks/sharepoint-sync-poll";
import { RECONCILE_SHAREPOINT_WRITE_RUNS_TASK } from "@/api/lib/scheduler/tasks/sharepoint-write-run-reconcile";
import { RECONCILE_SKILL_BLIND_TESTS_TASK } from "@/api/lib/scheduler/tasks/skill-blind-test-reconcile";
import { SWEEP_SKILL_BLIND_TESTS_TASK } from "@/api/lib/scheduler/tasks/skill-blind-test-retention";
import { SKILL_LAW_WATCH_TASK } from "@/api/lib/scheduler/tasks/skill-law-watch";
import { SYNC_SOFT_LAW_TASK } from "@/api/lib/scheduler/tasks/soft-law-sync";
import { REFRESH_STATUTE_SITEMAP_SHARDS_TASK } from "@/api/lib/scheduler/tasks/statute-sitemap-shard-refresh";
import { RECONCILE_STYLE_SET_PACKAGE_CLEANUPS_TASK } from "@/api/lib/scheduler/tasks/style-set-package-cleanup-reconcile";
import { PURGE_SYSTEM_AUDIT_RUNS_TASK } from "@/api/lib/scheduler/tasks/system-audit-retention";
import { CLEAN_TEMPLATE_DELETION_OBJECTS_TASK } from "@/api/lib/scheduler/tasks/template-deletion-cleanup";
import {
  RECONCILE_USAGE_POLICY_SEEDS_TASK,
  usagePolicySeedsConfigured,
} from "@/api/lib/scheduler/tasks/usage-policy-seed-reconcile";
import { WORK_ATTENTION_SCOUT_TASK } from "@/api/lib/scheduler/tasks/work-attention-scout";
import { BACKFILL_WORK_OBLIGATIONS_TASK } from "@/api/lib/scheduler/tasks/work-obligation-backfill";
import type { SchedulerDb } from "@/api/lib/scheduler/types";

type SchedulerJobDefinition = {
  id: string;
  task: RegisteredSchedulerTaskName;
  description: string;
  schedule: SchedulerSchedule;
  payload?: SchedulerPayload | null;
  payloadUpdate?: "preserve" | "replace";
  enabled?: boolean;
  /**
   * When a job's row is first created. `after-interval` (the default) waits
   * one full interval; `on-registration` is due at once, for a job whose
   * output readers depend on (a snapshot) and which must not leave a fresh
   * deployment without it for a whole interval; `afterMs` waits that long, for
   * a job that must outwait a rollout. Either way the runner's claim decides
   * which replica runs it, so only one does.
   */
  firstRun?: "after-interval" | "on-registration" | { afterMs: number };
};

/** The `nextRunAt` a job row is created with. */
export const initialNextRunAt = (
  {
    firstRun = "after-interval",
    schedule,
  }: Pick<SchedulerJobDefinition, "firstRun" | "schedule">,
  now: Date,
): Date => {
  if (typeof firstRun === "object") {
    return new Date(now.getTime() + firstRun.afterMs);
  }
  return firstRun === "on-registration" ? now : computeNextRunAt(schedule, now);
};

/**
 * Ends every pause beyond the 72-hour maximum at the maximum and clears a
 * `-infinity` deadline, which never paused anything. Rows written before the
 * bound can hold either, and the finite-deadline check refuses every later
 * update of such a row, the boot upsert included, so this runs first at each
 * boot. A bounded pause keeps no recorded start, so the pause audit reports it
 * on its next run. Returns the ids it bounded.
 */
export const boundSchedulerPauses = async (
  db: SchedulerDb,
): Promise<string[]> => {
  const negative = sql`'-infinity'::timestamptz`;
  // audit: skip — scheduler system state; each bounded job is logged below.
  const changed = await db
    .update(schedulerJobs)
    .set({
      pausedUntil: sql`CASE WHEN ${schedulerJobs.pausedUntil} = ${negative}
        THEN NULL ELSE now() + interval '72 hours' END`,
    })
    .where(
      or(
        gt(schedulerJobs.pausedUntil, sql`now() + interval '72 hours'`),
        eq(schedulerJobs.pausedUntil, negative),
      ),
    )
    .returning({
      id: schedulerJobs.id,
      pausedUntil: schedulerJobs.pausedUntil,
    });
  const bounded = changed
    .filter(({ pausedUntil }) => pausedUntil !== null)
    .map(({ id }) => id);
  for (const id of bounded) {
    logger.warn("scheduler.job.pause_bounded", { jobId: id });
  }
  return bounded;
};

const ensureSchedulerJob = async (
  definition: SchedulerJobDefinition,
): Promise<void> => {
  await upsertSchedulerJob(definition, rootDb);
};

export const upsertSchedulerJob = async (
  definition: SchedulerJobDefinition,
  db: Pick<Transaction, "select" | "insert">,
): Promise<void> => {
  const {
    description,
    enabled = true,
    id,
    payload = null,
    payloadUpdate = "replace",
    schedule,
    task,
  } = definition;
  const now = new Date();
  const nextRunAt = computeNextRunAt(schedule, now);
  const [existingJob] = await db
    .select({
      schedule: schedulerJobs.schedule,
      task: schedulerJobs.task,
    })
    .from(schedulerJobs)
    .where(eq(schedulerJobs.id, id))
    .limit(1);
  const shouldRefreshNextRunAt =
    !existingJob ||
    existingJob.task !== task ||
    !sameSchedule(existingJob.schedule, schedule);

  await db
    .insert(schedulerJobs)
    .values({
      description,
      enabled,
      id,
      nextRunAt: initialNextRunAt(definition, now),
      payload,
      schedule,
      task,
    })
    .onConflictDoUpdate({
      target: schedulerJobs.id,
      set: {
        description,
        enabled,
        ...(shouldRefreshNextRunAt && { nextRunAt }),
        ...(payloadUpdate === "replace" && { payload }),
        schedule,
        task,
      },
    });
};

/** Reconcile one committed definition without exposing the scheduler connection. */
export const reconcileCommittedFlowSchedule = async (
  identity: AggregateIdentities["definition"],
): Promise<void> =>
  await reconcileFlowSchedule(identity, {
    database: rootDb,
    upsert: upsertSchedulerJob,
  });

type OneShotSchedulerJob = Pick<
  SchedulerJobDefinition,
  "description" | "firstRun" | "id" | "payload" | "schedule"
> & { task: string; replaces?: readonly string[] };

/**
 * Create a one-shot job once. An existing row keeps its progress, and while
 * it is enabled moves from a task this one replaces to this one. So a task
 * whose stored progress an earlier build cannot read takes a new name: that
 * build has no handler for it, and does not know it as one it replaces, so it
 * neither runs the row nor takes it back while both run.
 */
export const ensureOneShotSchedulerJob = async ({
  description,
  firstRun,
  id,
  payload = null,
  replaces,
  schedule,
  task,
}: OneShotSchedulerJob): Promise<void> => {
  const insert = rootDb.insert(schedulerJobs).values({
    description,
    enabled: true,
    id,
    nextRunAt: initialNextRunAt(
      { schedule, ...(firstRun !== undefined && { firstRun }) },
      new Date(),
    ),
    payload,
    schedule,
    task,
  });
  if (replaces === undefined) {
    await insert.onConflictDoNothing({ target: schedulerJobs.id });
    return;
  }
  await insert.onConflictDoUpdate({
    target: schedulerJobs.id,
    set: { task },
    setWhere: sql`${schedulerJobs.enabled} AND ${inArray(schedulerJobs.task, [...replaces])}`,
  });
};

/**
 * How a declared job is registered. `oneShot` jobs retire themselves once
 * their backfill completes, so a missing row is expected for them and only
 * `recurring` ids are asserted present after registration.
 */
type SchedulerJobRegistration =
  | { mode: "recurring" }
  | {
      mode: "oneShot";
      /** Earlier names of the job's task; registration moves its row off them. */
      replaces?: readonly [
        RetiredSchedulerTaskName,
        ...RetiredSchedulerTaskName[],
      ];
    };

type DeclaredSchedulerJob = SchedulerJobDefinition &
  SchedulerJobRegistration & {
    /**
     * What one run reads: a measured budget, the shared load governor, or a
     * shrink-only ledger entry for jobs registered before read budgets. See
     * `@/api/lib/db/read-budgets`.
     */
    reads: ScheduledJobReads;
  };

/**
 * Every job this deployment is expected to run, as data rather than as a
 * sequence of calls.
 *
 * The declaration being a value is what lets boot compare it against what is
 * actually registered. A job that exists only as code nobody runs produces no
 * error, no log and no metric — the failure is indistinguishable from "there
 * was no work to do" — so the set has to be checkable from outside the loop.
 */
export const DECLARED_SCHEDULER_JOBS = [
  {
    description: "Delete request receipts past their replay window",
    id: "requests.sweepReceipts.hourly",
    mode: "recurring",
    payloadUpdate: "preserve",
    payload: { paused: false },
    schedule: { type: "interval", everyMs: 60 * 60 * 1000 },
    task: SWEEP_REQUEST_RECEIPTS_TASK,
    reads: { budget: "scheduled.requests.sweepReceipts" },
  },
  {
    description: "Precompute the public case-law coverage answer",
    id: SCHEDULER_BACKFILL_IDS.coverage,
    firstRun: "on-registration",
    mode: "recurring",
    schedule: {
      type: "interval",
      everyMs: CASE_LAW_COVERAGE_REFRESH_INTERVAL_MS,
    },
    task: REFRESH_CASE_LAW_COVERAGE_TASK,
    reads: {
      budget: "scheduled.caseLaw.refreshCoverage",
      governance: "load-governed",
    },
  },
  {
    description: "Report scheduler pauses older than 24 hours",
    id: "scheduler.pauseAudit.hourly",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 60 * 1000 },
    task: AUDIT_SCHEDULER_PAUSES_TASK,
    reads: "unmeasured",
  },
  {
    description: "Release queued PDFs to the searchable-text worker",
    id: "documentProcessing.dispatchOcr.configuredInterval",
    mode: "recurring",
    schedule: {
      type: "interval",
      everyMs: envBase.DOCUMENT_OCR_BATCH_INTERVAL_MINUTES * 60_000,
    },
    task: DISPATCH_DOCUMENT_OCR_TASK,
    reads: "unmeasured",
  },
  {
    description:
      "Release queued native extraction runs and extract small uploads here",
    id: "documentProcessing.dispatchNativeExtraction.twoMinute",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 2 * 60 * 1000 },
    task: DISPATCH_NATIVE_EXTRACTION_TASK,
    reads: "unmeasured",
  },
  {
    description: "Dispatch document deadline scouts nothing has picked up",
    id: "documentProcessing.recoverDeadlineScouts.fiveMinute",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 5 * 60 * 1000 },
    task: RECOVER_DOCUMENT_DEADLINE_SCOUTS_TASK,
    reads: "unmeasured",
  },
  {
    description:
      "Reconcile abandoned server-generated entity and version objects",
    id: "entityBuffers.reconcileIntents.minutely",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: RECONCILE_BUFFER_INTENTS_TASK,
    reads: "unmeasured",
  },
  {
    description: "Reconcile abandoned organization file reservations",
    id: "files.reconcileReservations.fiveMinute",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 5 * 60 * 1000 },
    task: RECONCILE_ORGANIZATION_FILE_RESERVATIONS_TASK,
    reads: "unmeasured",
  },
  {
    description: "File inbound mail deliveries from the provider queue",
    enabled:
      resolveInboundMailReceiving(env).unwrap(
        "Boot validates the inbound mail receiving configuration",
      ).type === "enabled",
    id: "inboundMail.receive.minutely",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: RECEIVE_INBOUND_MAIL_TASK,
    reads: "unmeasured",
  },
  {
    description: "Mark account addresses the mail provider refuses",
    enabled:
      resolveEmailEvents(env).unwrap(
        "Boot validates the email events configuration",
      ).type === "enabled",
    id: "emailDeliverability.receive.fiveMinute",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 5 * 60 * 1000 },
    task: RECEIVE_EMAIL_DELIVERABILITY_TASK,
    reads: "unmeasured",
  },
  {
    description: "Delete expired contact extraction uploads and their rows",
    id: "contacts.sweepExtractionUploads.hourly",
    mode: "recurring",
    payloadUpdate: "preserve",
    schedule: { type: "interval", everyMs: 60 * 60 * 1000 },
    task: SWEEP_CONTACT_EXTRACTION_UPLOADS_TASK,
    reads: { budget: "scheduled.contacts.sweepExtractionUploads" },
  },
  {
    description: "Delete expired comparison staging objects and their rows",
    id: "fileComparisons.sweepExpired.fiveMinute",
    mode: "recurring",
    payloadUpdate: "preserve",
    schedule: { type: "interval", everyMs: 5 * 60 * 1000 },
    task: SWEEP_FILE_COMPARISON_UPLOADS_TASK,
    reads: "unmeasured",
  },
  {
    description: "Delete corpus objects from cancelled case-law uploads",
    id: "caseLaw.reconcileCorpusUploadIntents.minutely",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: RECONCILE_CASE_LAW_CORPUS_UPLOAD_INTENTS_TASK,
    reads: "unmeasured",
  },
  {
    description: "Recount the shards the public case-law sitemap index lists",
    id: "caseLaw.refreshSitemapShards.hourly",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 60 * 1000 },
    task: REFRESH_CASE_LAW_SITEMAP_SHARDS_TASK,
    reads: { budget: "scheduled.caseLaw.refreshSitemapShards" },
  },
  {
    description:
      "Fold newer case-law decision timestamps into the public sitemap shards",
    id: SCHEDULER_BACKFILL_IDS.sitemapTouches,
    firstRun: "on-registration",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: FOLD_CASE_LAW_SITEMAP_TOUCHES_TASK,
    reads: "load-governed",
  },
  {
    description:
      "Hand decisions whose stored copy readers refuse back to the document queue",
    id: SCHEDULER_BACKFILL_IDS.refusedCopies,
    firstRun: "on-registration",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 5 * 60 * 1000 },
    task: REOPEN_CASE_LAW_REFUSED_COPIES_TASK,
    reads: "load-governed",
  },
  {
    description:
      "Render the public case-law sitemap files ahead of their requests",
    id: SCHEDULER_BACKFILL_IDS.sitemapFiles,
    firstRun: "on-registration",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: RENDER_CASE_LAW_SITEMAP_SHARD_FILES_TASK,
    reads: "load-governed",
  },
  {
    // Hourly: nothing alarms on these gauges at a finer resolution, and a
    // source falls behind by sync cycles, not minutes. The id is the row's
    // key and outlives its old cadence: a new id would register a second
    // job beside the existing row, which only retires by task name.
    description: "Report case-law projection backlog and source freshness",
    id: "caseLaw.reportFreshness.fiveMinute",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 60 * 1000 },
    task: REPORT_CASE_LAW_FRESHNESS_TASK,
    reads: { budget: "scheduled.caseLaw.reportFreshness" },
  },
  {
    description:
      "Record organizations created without an access state as self-managed-keys while the state is not enforced",
    id: "organizations.recordMissingAccessStates.hourly",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 60 * 1000 },
    task: RECORD_MISSING_ORGANIZATION_ACCESS_STATES_TASK,
    reads: "unmeasured",
  },
  {
    description:
      "Reset the restricted review organization and seed its sample data again",
    enabled: readReviewOrganizationConfig() !== null,
    id: "reviewOrganization.reset.nightly",
    mode: "recurring",
    schedule: {
      type: "daily",
      hour: 3,
      minute: 30,
      timeZone: "Europe/Prague",
    },
    task: RESET_REVIEW_ORGANIZATION_TASK,
    reads: "unmeasured",
  },
  {
    description: "Fold incremental case-law population deltas",
    id: SCHEDULER_BACKFILL_IDS.populationCounts,
    firstRun: "on-registration",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: FOLD_CASE_LAW_POPULATION_COUNTS_TASK,
    reads: "load-governed",
  },
  {
    description:
      "Delete corpus projection revision rows a later revision supersedes",
    id: SCHEDULER_BACKFILL_IDS.projectionRevisions,
    firstRun: "on-registration",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: SWEEP_CORPUS_PROJECTION_REVISIONS_TASK,
    reads: "load-governed",
  },
  {
    description:
      "Delete corpus change log rows every live serving route has proved",
    id: SCHEDULER_BACKFILL_IDS.changeLogPrune,
    firstRun: "on-registration",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: PRUNE_CORPUS_CHANGE_LOG_TASK,
    reads: "load-governed",
  },
  {
    description:
      "Delete corpus projection revisions cancelled more than a day ago",
    enabled: env.CORPUS_PROJECTION_INTENT_RETENTION_ENABLED,
    id: SCHEDULER_BACKFILL_IDS.intentRetention,
    firstRun: "on-registration",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: RETAIN_CORPUS_PROJECTION_INTENTS_TASK,
    reads: "load-governed",
  },
  {
    description:
      "Resume the case-law population seed that startup admits while pending",
    id: SCHEDULER_REPAIR_BACKFILL_IDS.populationSeed,
    firstRun: "on-registration",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: SEED_CASE_LAW_POPULATION_COUNTS_TASK,
    reads: "load-governed",
  },
  {
    description:
      "Follow source redistribution changes into the decisions that mirror them",
    id: SCHEDULER_BACKFILL_IDS.sourceRedistribution,
    firstRun: "on-registration",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: MIRROR_CASE_LAW_SOURCE_REDISTRIBUTION_TASK,
    reads: "load-governed",
  },
  {
    description:
      "Decide the citations of hosts whose write reopened more than it settled",
    id: SCHEDULER_BACKFILL_IDS.citationHostReopens,
    firstRun: "on-registration",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: DRAIN_CASE_LAW_CITATION_HOST_REOPENS_TASK,
    reads: "load-governed",
  },
  {
    description: "Reopen citations affected by changed decision keys",
    id: SCHEDULER_BACKFILL_IDS.citationKeyReopens,
    firstRun: "on-registration",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: DRAIN_CASE_LAW_CITATION_KEY_REOPENS_TASK,
    reads: "load-governed",
  },
  {
    description:
      "Project the published decisions written before the calendar counts existed",
    id: SCHEDULER_BACKFILL_IDS.calendarSeed,
    firstRun: "on-registration",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: SEED_CASE_LAW_CALENDAR_COUNTS_TASK,
    reads: "load-governed",
  },
  {
    description: "Recount the shards the public statute sitemap index lists",
    id: "legislation.refreshSitemapShards.hourly",
    mode: "recurring",
    schedule: {
      type: "interval",
      everyMs: STATUTE_SITEMAP_REFRESH_INTERVAL_MS,
    },
    task: REFRESH_STATUTE_SITEMAP_SHARDS_TASK,
    reads: "unmeasured",
  },
  {
    description: "Recount the statute facets the public listing offers",
    id: "legislation.refreshFacetCounts.hourly",
    mode: "recurring",
    firstRun: "on-registration",
    schedule: {
      type: "interval",
      everyMs: LEGISLATION_FACET_REFRESH_INTERVAL_MS,
    },
    task: REFRESH_LEGISLATION_FACETS_TASK,
    reads: "unmeasured",
  },
  {
    description: "Recount each case-law source's arrivals of the last week",
    id: "caseLaw.refreshSourceArrivals.threeHourly",
    firstRun: "on-registration",
    mode: "recurring",
    schedule: {
      type: "interval",
      everyMs: SOURCE_ARRIVALS_REFRESH_INTERVAL_MS,
    },
    task: REFRESH_CASE_LAW_SOURCE_ARRIVALS_TASK,
    reads: "unmeasured",
  },
  {
    description: "Complete accepted case-law erasures",
    id: SCHEDULER_BACKFILL_IDS.claimedErasures,
    mode: "recurring",
    payloadUpdate: "preserve",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: RECONCILE_CLAIMED_ERASURES_TASK,
    reads: "load-governed",
  },
  {
    description: "Complete case-law supplement absorptions left pending",
    id: SCHEDULER_BACKFILL_IDS.absorptionHolds,
    mode: "recurring",
    payloadUpdate: "preserve",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: RECONCILE_ABSORPTION_HOLDS_TASK,
    reads: "load-governed",
  },
  {
    description: "Delete raw objects of erased or never-written decisions",
    id: "caseLaw.reconcileRawSweeps.minutely",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: RECONCILE_CASE_LAW_RAW_SWEEPS_TASK,
    reads: "unmeasured",
  },
  {
    description:
      "Move decisions into per-decision raw storage and check their objects",
    id: "caseLaw.reconcileRawRows.minutely",
    mode: "recurring",
    payloadUpdate: "preserve",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: RECONCILE_CASE_LAW_RAW_ROWS_TASK,
    reads: "unmeasured",
  },
  {
    description: "Reconcile typed identifiers for case-law decisions",
    id: SCHEDULER_BACKFILL_IDS.decisionIdentifiers,
    mode: "recurring",
    payloadUpdate: "preserve",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: RECONCILE_CASE_LAW_DECISION_IDENTIFIERS_TASK,
    reads: "load-governed",
  },
  {
    description: "Find raw objects no live decision owns",
    id: "caseLaw.censusRawObjects.fiveMinute",
    mode: "recurring",
    payloadUpdate: "preserve",
    schedule: { type: "interval", everyMs: 5 * 60 * 1000 },
    task: CENSUS_CASE_LAW_RAW_OBJECTS_TASK,
    reads: "unmeasured",
  },
  {
    description:
      "Backfill durable case-law redaction tombstones and search cleanup",
    id: REDACTION_TOMBSTONE_BACKFILL_JOB_ID,
    mode: "oneShot",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: BACKFILL_CASE_LAW_REDACTION_TOMBSTONES_TASK,
    replaces: ["caseLaw.backfillRedactionTombstones"],
    reads: { budget: "scheduled.caseLaw.redactionTombstones.v3" },
  },
  {
    description: "Move stored agent client values to the shared envelope",
    enabled: env.AGENT_CLIENT_STORAGE_V1_ENABLED,
    id: "agentClients.backfillStorage.minutely",
    mode: "recurring",
    payloadUpdate: "preserve",
    payload: { paused: false, completed: false },
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: BACKFILL_AGENT_CLIENT_STORAGE_TASK,
    reads: "unmeasured",
  },
  {
    description:
      "Backfill provision-citation scopes and state, then validate the provision-row CHECKs",
    id: SCHEDULER_BACKFILL_IDS.provisionState,
    mode: "recurring",
    payloadUpdate: "preserve",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: BACKFILL_CASE_LAW_PROVISION_STATE_TASK,
    reads: {
      budget: "scheduled.caseLaw.backfillProvisionState",
      governance: "load-governed",
    },
  },
  {
    description:
      "Attach publisher expression ids to legislation rows stored without one",
    id: SCHEDULER_BACKFILL_IDS.expressionIds,
    mode: "recurring",
    payloadUpdate: "preserve",
    schedule: { type: "interval", everyMs: 5 * 60 * 1000 },
    task: BACKFILL_LEGISLATION_EXPRESSION_IDS_TASK,
    reads: {
      budget: "scheduled.legislation.backfillExpressionIds",
      governance: "load-governed",
    },
  },
  {
    description: "Derive parsed input state for historical case-law decisions",
    id: SCHEDULER_BACKFILL_IDS.parsedInputState,
    mode: "oneShot",
    payloadUpdate: "preserve",
    schedule: { type: "interval", everyMs: 5 * 60 * 1000 },
    task: BACKFILL_CASE_LAW_PARSED_INPUT_STATE_TASK,
    reads: "load-governed",
  },
  {
    description:
      "Derive the listing-only and published columns of earlier case-law decisions",
    id: CASE_LAW_LISTING_ONLY_BACKFILL_JOB_ID,
    mode: "oneShot",
    payloadUpdate: "preserve",
    schedule: { type: "interval", everyMs: 5 * 60 * 1000 },
    task: BACKFILL_CASE_LAW_LISTING_ONLY_TASK,
    reads: "load-governed",
  },
  {
    description: "Emit persisted backfill health gauges",
    id: "backfill.heartbeat.minutely",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: BACKFILL_HEARTBEAT_TASK,
    reads: "unmeasured",
  },
  {
    description: "Check data-correctness invariants over pipeline outputs",
    id: "observability.checkDataInvariants.hourly",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 60 * 1000 },
    task: CHECK_DATA_INVARIANTS_TASK,
    reads: "unmeasured",
  },
  {
    description:
      "Move withdrawal reasons from the index-job failure column to detail",
    id: "corpusIndex.backfillJobDetail.v1",
    mode: "oneShot",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: BACKFILL_CORPUS_INDEX_JOB_DETAIL_TASK,
    reads: "unmeasured",
  },
  {
    description: "Periodically repair governed work rows for legacy tasks",
    enabled: env.FEATURE_GOVERNED_WORKFLOW,
    id: "workObligations.backfillLegacyTasks.v1",
    mode: "recurring",
    payloadUpdate: "preserve",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: BACKFILL_WORK_OBLIGATIONS_TASK,
    reads: "unmeasured",
  },
  {
    description: "Check active skill citations against changed legislation",
    enabled: true,
    id: "agentSkills.watchLawChanges.minutely",
    mode: "recurring",
    payloadUpdate: "preserve",
    schedule: { type: "interval", everyMs: 60_000 },
    task: SKILL_LAW_WATCH_TASK,
    reads: { budget: "scheduled.agentSkills.watchLawChanges" },
  },
  {
    description: "Surface stuck and at-risk governed work as inbox signals",
    enabled: env.FEATURE_GOVERNED_WORKFLOW,
    id: "workObligations.attentionScout.hourly",
    mode: "recurring",
    payloadUpdate: "preserve",
    schedule: { type: "interval", everyMs: 60 * 60 * 1000 },
    task: WORK_ATTENTION_SCOUT_TASK,
    reads: "unmeasured",
  },
  {
    description: "Repair stale chat search projections",
    id: "search.repairChatIndex.fiveMinute",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 5 * 60 * 1000 },
    task: REPAIR_CHAT_SEARCH_INDEX_TASK,
    reads: "unmeasured",
  },
  {
    description:
      "Drain the entity, contact, matter, and chat search projection repair queue",
    id: "search.repairProjections.oneMinute",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: REPAIR_SEARCH_PROJECTIONS_TASK,
    reads: "unmeasured",
  },
  {
    description: "Re-enqueue flow-run steps no queued job owns anymore",
    id: "flows.reconcileOrphanRuns.fiveMinute",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 5 * 60 * 1000 },
    task: RECONCILE_FLOW_RUN_ORPHANS_TASK,
    reads: "unmeasured",
  },
  {
    description: "Bring every flow's schedule in line with the flow",
    id: "flows.reconcileSchedules.fifteenMinute",
    mode: "recurring",
    payloadUpdate: "preserve",
    schedule: { type: "interval", everyMs: 15 * 60 * 1000 },
    task: RECONCILE_FLOW_SCHEDULES_TASK,
    reads: { budget: "scheduled.flows.reconcileSchedules" },
  },
  {
    description: "Re-drive file derivatives no queued job owns anymore",
    id: "files.repairDerivatives.fiveMinute",
    mode: "recurring",
    payloadUpdate: "preserve",
    schedule: { type: "interval", everyMs: 5 * 60 * 1000 },
    task: REPAIR_FILE_DERIVATIVES_TASK,
    reads: "unmeasured",
  },
  {
    description: "Do the work committed writes still owe",
    id: "owedWork.run.minute",
    mode: "recurring",
    payloadUpdate: "preserve",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: RUN_OWED_WORK_TASK,
    reads: { budget: "scheduled.owedWork.run" },
  },
  {
    description: "Owe the keeping of uploads already open in held matters",
    id: SCHEDULER_BACKFILL_IDS.heldUploads,
    mode: "oneShot",
    payloadUpdate: "preserve",
    firstRun: { afterMs: HELD_UPLOAD_BACKFILL_DELAY_MS },
    schedule: { type: "interval", everyMs: 5 * 60 * 1000 },
    task: BACKFILL_HELD_UPLOADS_TASK,
    reads: "load-governed",
  },
  {
    description: "End chat turns whose owner stopped renewing its lease",
    id: "chat.reapOwnerlessTurns.minute",
    mode: "recurring",
    payloadUpdate: "preserve",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: REAP_OWNERLESS_CHAT_TURNS_TASK,
    reads: "unmeasured",
  },
  {
    description:
      "Tell members who asked that their computer's agent usage limit reset",
    id: "chat.sendLimitReminders.minute",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: SEND_CHAT_LIMIT_REMINDERS_TASK,
    reads: { budget: "scheduled.chat.sendLimitReminders" },
  },
  {
    description: "Delete expired unused registrations",
    id: "auth.sweepRegistrations.hour",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 60 * 1000 },
    task: SWEEP_REGISTRATIONS_TASK,
    reads: "unmeasured",
  },
  {
    description: "Delete system audit runs past retention",
    id: "audit.purgeSystemRuns.day",
    mode: "recurring",
    schedule: { type: "interval", everyMs: DAY_IN_MS },
    task: PURGE_SYSTEM_AUDIT_RUNS_TASK,
    reads: "unmeasured",
  },
  {
    description: "Redact expired completed provider event details",
    id: "usage.redactWebhookEvents.minute",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: REDACT_HOSTED_USAGE_WEBHOOK_EVENTS_TASK,
    reads: "unmeasured",
    enabled: env.HOSTED_USAGE_WEBHOOK_RETENTION_DAYS !== undefined,
  },
  {
    description: "Erase deleted organizations' hosted billing customers",
    id: "usage.eraseHostedCustomers.minute",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: ERASE_HOSTED_CUSTOMERS_TASK,
    reads: { budget: "scheduled.usage.eraseHostedCustomers" },
    enabled: env.HOSTED_USAGE_PROVIDER === "polar",
  },
  {
    description: "Converge usage policies on the deployment's configured seeds",
    id: "usage.reconcilePolicySeeds.hourly",
    mode: "recurring",
    firstRun: "on-registration",
    schedule: { type: "interval", everyMs: 60 * 60 * 1000 },
    task: RECONCILE_USAGE_POLICY_SEEDS_TASK,
    reads: { budget: "scheduled.usage.reconcilePolicySeeds" },
    enabled: usagePolicySeedsConfigured(env.STELLA_USAGE_POLICY_SEEDS),
  },
  {
    // On every deployment: the queue outlives the settings that filled it.
    description:
      "Delete transcripts ElevenLabs kept for dictation without zero retention",
    id: "dictation.deleteKeptTranscripts.minute",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: DELETE_KEPT_TRANSCRIPTS_TASK,
    reads: { budget: "scheduled.dictation.deleteKeptTranscripts" },
  },
  {
    description:
      "Recount library usage that is due and purge uses past ninety days",
    id: "library.recountUsage.minute",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: RECOUNT_LIBRARY_USAGE_TASK,
    reads: { budget: "scheduled.library.recountUsage" },
  },
  {
    description: "Delete expired action cost observations",
    id: "actions.sweepCosts.minute",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: SWEEP_ACTION_COSTS_TASK,
    reads: "unmeasured",
    enabled:
      isDeploymentFeatureEnabled("FEATURE_ACTION_COST_RECORDS") &&
      env.ACTION_COST_RETENTION_DAYS !== undefined,
  },
  {
    description: "Delete chat command receipts past their retention",
    id: "chat.sweepCommandReceipts.tenMinute",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 10 * 60 * 1000 },
    task: SWEEP_CHAT_COMMAND_RECEIPTS_TASK,
    reads: { budget: "scheduled.chat.sweepCommandReceipts" },
  },
  {
    description: "Delete expired closed chat run logs",
    id: "chat.sweepRunLogs.minute",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: SWEEP_CHAT_RUN_LOGS_TASK,
    reads: "unmeasured",
  },
  {
    description:
      "Delete the records of deleted matters that no legal hold retains any more",
    id: "legalHolds.finishMatterDeletions.hourly",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 60 * 1000 },
    task: FINISH_MATTER_DELETIONS_TASK,
    reads: { budget: "scheduled.legalHolds.finishMatterDeletions" },
  },
  {
    description:
      "Fail stuck skill blind tests and re-drive the ones no queued job owns anymore",
    id: "skillBlindTests.reconcileQueuedRuns.fiveMinute",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 5 * 60 * 1000 },
    task: RECONCILE_SKILL_BLIND_TESTS_TASK,
    reads: { budget: "scheduled.skillBlindTests.reconcileQueuedRuns" },
  },
  {
    description:
      "Delete skill blind tests past their expiry or without their skill",
    id: "skillBlindTests.sweepExpired.hourly",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 60 * 1000 },
    task: SWEEP_SKILL_BLIND_TESTS_TASK,
    reads: { budget: "scheduled.skillBlindTests.sweepExpired" },
  },
  {
    description: "Delete chat subagent runs past their retention",
    id: "chat.sweepSubagentRuns.tenMinute",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 10 * 60 * 1000 },
    task: SWEEP_CHAT_SUBAGENT_RUNS_TASK,
    reads: { budget: "scheduled.chat.sweepSubagentRuns" },
  },
  {
    description: "Clear expired chat secret payloads",
    id: "chat.purgeSecrets.minute",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: PURGE_CHAT_SECRETS_TASK,
    reads: "unmeasured",
  },
  {
    description:
      "Fail stuck document review runs and re-drive the ones no queued job owns anymore",
    id: "documentReviews.reconcileQueuedRuns.fiveMinute",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 5 * 60 * 1000 },
    task: RECONCILE_DOCUMENT_REVIEW_RUNS_TASK,
    reads: "unmeasured",
  },
  {
    description:
      "Fail stuck list verification and fact extraction runs and re-drive the ones no queued job owns anymore",
    id: "listVerifications.reconcileQueuedRuns.fiveMinute",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 5 * 60 * 1000 },
    task: RECONCILE_LIST_VERIFICATION_RUNS_TASK,
    reads: "unmeasured",
  },
  {
    description:
      "Re-drive bilingual translation runs no queued job owns anymore",
    id: "bilingualTranslations.reconcileQueuedRuns.fiveMinute",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 5 * 60 * 1000 },
    task: RECONCILE_BILINGUAL_RUNS_TASK,
    reads: "unmeasured",
  },
  {
    description:
      "Re-drive report exports no queued job owns anymore, and fail the ones that outlived it",
    id: "reportExports.reconcileQueued.fiveMinute",
    mode: "recurring",
    payloadUpdate: "preserve",
    schedule: { type: "interval", everyMs: 5 * 60 * 1000 },
    task: RECONCILE_REPORT_EXPORTS_TASK,
    reads: "unmeasured",
  },
  {
    description:
      "Delete expired data export files, fail stalled export runs, and requeue lost export jobs",
    id: "dataExports.maintain.fiveMinute",
    mode: "recurring",
    payloadUpdate: "preserve",
    schedule: { type: "interval", everyMs: 5 * 60 * 1000 },
    task: MAINTAIN_DATA_EXPORTS_TASK,
    reads: { budget: "scheduled.dataExports.maintain" },
  },
  {
    description:
      "Delete packages recorded by style set replacements and deletions",
    id: "styleSets.reconcilePackageCleanups.fiveMinute",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 5 * 60 * 1000 },
    task: RECONCILE_STYLE_SET_PACKAGE_CLEANUPS_TASK,
    reads: "unmeasured",
  },
  {
    description: "Delete template objects recorded by committed deletions",
    id: "templates.cleanDeletionObjects.oneMinute",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: CLEAN_TEMPLATE_DELETION_OBJECTS_TASK,
    reads: "unmeasured",
  },
  {
    description: "Erase skill file originals recorded by committed deletions",
    id: "agentSkills.cleanOriginalObjects.oneMinute",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 1000 },
    task: CLEAN_AGENT_SKILL_ORIGINAL_OBJECTS_TASK,
    reads: { budget: "scheduled.agentSkills.cleanOriginalObjects" },
  },
  {
    description:
      "Repair entity search timestamps and persisted preview passages",
    id: "search.repairSemanticTimestamps.v2",
    mode: "oneShot",
    schedule: { type: "interval", everyMs: 60_000 },
    task: REPAIR_SEARCH_SEMANTIC_TIMESTAMPS_TASK,
    reads: "unmeasured",
  },
  {
    description: "Sync tracked InfoSoud cases into matter agenda",
    id: "infosoud.syncTrackedCases.nightly",
    mode: "recurring",
    schedule: {
      type: "daily",
      hour: 3,
      minute: 0,
      timeZone: "Europe/Prague",
    },
    task: INFO_SOUD_SYNC_TRACKED_CASES_TASK,
    reads: "unmeasured",
  },
  {
    description: "Advance contact screening backfills",
    id: "sanctions.backfillMonitoring.minute",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60_000 },
    task: BACKFILL_SANCTIONS_MONITORING_TASK,
    reads: "unmeasured",
  },
  {
    description: "Drain contact screening work",
    id: "sanctions.drainMonitoring.minute",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60_000 },
    task: DRAIN_SANCTIONS_MONITORING_TASK,
    reads: "unmeasured",
  },
  {
    description: "Sync regulator guidance from served sources",
    enabled: env.SOFT_LAW_SYNC_ENABLED,
    id: "softLaw.sync.daily",
    mode: "recurring",
    schedule: { type: "interval", everyMs: DAY_IN_MS },
    task: SYNC_SOFT_LAW_TASK,
    reads: { budget: "scheduled.softLaw.sync" },
  },
  {
    description: "Refresh official reference interest rates",
    id: "referenceRates.refresh.sixHourly",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 6 * 60 * 60 * 1000 },
    task: REFRESH_REFERENCE_RATES_TASK,
    reads: { budget: "scheduled.referenceRates.refresh" },
  },
  {
    description: "Refresh global reference lists",
    id: "sanctions.refreshSources.twoHourly",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 2 * 60 * 60 * 1000 },
    task: REFRESH_SANCTIONS_SOURCES_TASK,
    reads: "unmeasured",
  },
  {
    description: "Expire abandoned desktop edit sessions past their token TTL",
    id: "desktopEditSessions.expire.hourly",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 60 * 60 * 1000 },
    task: EXPIRE_DESKTOP_EDIT_SESSIONS_TASK,
    reads: "unmeasured",
  },
  {
    description:
      "Age AI memories through the active -> stale -> archived lifecycle",
    enabled: isFeatureDeployed(FEATURE_REGISTRY, AI_MEMORY_FEATURE_ID),
    id: "memory.curator.nightly",
    mode: "recurring",
    schedule: {
      type: "daily",
      hour: 2,
      minute: 0,
      timeZone: "Europe/Prague",
    },
    task: MEMORY_CURATOR_TASK,
    reads: "unmeasured",
  },
  {
    description:
      "Extract suggested AI memories from new chat-thread compactions",
    enabled: isFeatureDeployed(FEATURE_REGISTRY, AI_MEMORY_FEATURE_ID),
    id: "memory.extractor.hourly",
    mode: "recurring",
    schedule: {
      type: "interval",
      everyMs: 60 * 60 * 1000,
    },
    task: MEMORY_EXTRACTOR_TASK,
    reads: "unmeasured",
  },
  {
    description: "Check synced SharePoint links for changes in SharePoint",
    enabled: isDeploymentFeatureEnabled("FEATURE_SHAREPOINT_SYNC"),
    id: "sharepoint.syncPoll.everyFiveMinutes",
    mode: "recurring",
    schedule: {
      type: "interval",
      everyMs: SHAREPOINT_SYNC_POLL.intervalMs,
    },
    task: SHAREPOINT_SYNC_POLL_TASK,
    reads: { budget: "scheduled.sharepoint.syncPoll" },
  },
  {
    description:
      "Close writes to SharePoint that lost their worker, re-drive the ones no queued job owns anymore, and delete ended ones past their retention",
    id: "sharepoint.reconcileWriteRuns.fiveMinute",
    mode: "recurring",
    schedule: { type: "interval", everyMs: 5 * 60 * 1000 },
    task: RECONCILE_SHAREPOINT_WRITE_RUNS_TASK,
    reads: { budget: "scheduled.sharepoint.reconcileWriteRuns" },
  },
  {
    description:
      "Fold new chat-thread messages into their durable compaction checkpoint",
    id: "chat.compactThreads.everyFiveMinutes",
    mode: "recurring",
    schedule: {
      type: "interval",
      everyMs: 5 * 60 * 1000,
    },
    task: CHAT_THREAD_COMPACTOR_TASK,
    reads: "unmeasured",
  },
] as const satisfies readonly DeclaredSchedulerJob[];

/**
 * Register every declared job, then verify the registration actually landed.
 *
 * The verification is the point. An empty `scheduler_jobs` table is exactly
 * what a deployment with no scheduler process looks like, and a staleness
 * check over its rows passes vacuously in that state: zero rows means zero
 * stale rows. Comparing against the declared set is what makes "nothing is
 * registered" loud instead of silent.
 */
export const ensureDefaultSchedulerJobs = async (): Promise<void> => {
  if (env.HOSTED_USAGE_WEBHOOK_RETENTION_DAYS === undefined) {
    logger.info("scheduler.provider_event_retention_disabled", {
      reason: "HOSTED_USAGE_WEBHOOK_RETENTION_DAYS is unset",
    });
  }
  await boundSchedulerPauses(rootDb);
  for (const job of DECLARED_SCHEDULER_JOBS) {
    // Sequential on purpose: each upsert is a read followed by a write, so
    // issuing all of them at once puts more concurrent statements in flight
    // than the root pool holds, and registration is on no latency path.
    // Bounded by the declared list.
    await (job.mode === "oneShot"
      ? ensureOneShotSchedulerJob(job)
      : ensureSchedulerJob(job));
  }

  const registered = new Set(
    (await rootDb.select({ id: schedulerJobs.id }).from(schedulerJobs)).map(
      ({ id }) => id,
    ),
  );
  const missing = DECLARED_SCHEDULER_JOBS.filter(
    ({ id, mode }) => mode === "recurring" && !registered.has(id),
  ).map(({ id }) => id);

  if (missing.length > 0) {
    panic(`scheduler jobs declared but not registered: ${missing.join(", ")}`);
  }

  await retireSchedulerJobs(RETIRED_SCHEDULER_TASK_NAMES);
};

/**
 * A persisted job whose task was removed is undrivable: the scheduler would
 * keep claiming it and executing nothing, invisibly. Registration only upserts
 * declared jobs, so a removed task is retired here by its name. A task this
 * build merely does not know is left alone: during a rolling deploy it belongs
 * to the newer build, and disabling it from an older replica would stop that
 * job until a newer replica boots again. Disable rather than delete: the row
 * remains as an audit record, and a rollback requires an explicit operator
 * re-enable. One guarded update, so a concurrent change to a row's task or
 * enabled state cannot be overwritten from a stale read; only rows the update
 * actually changed are logged.
 */
export const retireSchedulerJobs = async (
  retiredTaskNames: readonly string[],
): Promise<void> => {
  // audit: skip — scheduler system state with no member actor; each retired job is logged below.
  const retired = await rootDb
    .update(schedulerJobs)
    .set({ enabled: false })
    .where(
      and(
        eq(schedulerJobs.enabled, true),
        inArray(schedulerJobs.task, [...retiredTaskNames]),
      ),
    )
    .returning({ id: schedulerJobs.id, task: schedulerJobs.task });
  for (const { id, task } of retired) {
    logger.warn("scheduler.job_retired", { jobId: id, task });
  }
};
