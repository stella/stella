import type { QueueAuthority } from "@/api/lib/member-run-queues";
import type { RegisteredSchedulerTaskName } from "@/api/lib/scheduler/registry";

/**
 * Calls that settle, each time a member run executes, that its member may
 * still act where the run reads and writes.
 */
export const MEMBER_RUN_ACTOR_RESOLVERS = [
  "createRootRunActor",
  "resolveMemberAuthorization",
  // Holds the member's rows for the whole transaction that reads and writes.
  "holdMemberAccessOnTx",
] as const;

type MemberRunActorResolver = (typeof MEMBER_RUN_ACTOR_RESOLVERS)[number];

type TaskAuthorityBase = {
  /** The module that implements the task the registry runs. */
  module: string;
  /** Why the task runs under this authority. */
  reason: string;
};

/**
 * Whose authority a scheduler task runs under, in the terms of
 * `QUEUE_AUTHORITY` (apps/api/src/lib/member-run-queues.ts).
 *
 * `unclassified` is for a task whose code does not settle who it acts for;
 * `scripts/queue-authority.ts` holds those to its shrink-only baseline.
 */
export type SchedulerTaskAuthorityEntry =
  | (TaskAuthorityBase & {
      authority: Exclude<QueueAuthority, "member-run">;
    })
  | (TaskAuthorityBase & {
      authority: "member-run";
      /** Where the task settles its member's access each time it runs, or
       *  `null` when it does not (held to the baseline). */
      runActor: { module: string; resolver: MemberRunActorResolver } | null;
    })
  | (TaskAuthorityBase & { authority: "unclassified" });

/** Every registered scheduler task, classified. A task added to the
 *  scheduler registry without a row here does not compile. */
export type SchedulerTaskAuthorityRegistry = Record<
  RegisteredSchedulerTaskName,
  SchedulerTaskAuthorityEntry
>;

const TASKS = "apps/api/src/lib/scheduler/tasks";

const platform = (module: string, reason: string) =>
  ({
    authority: "org-automation",
    module: `${TASKS}/${module}`,
    reason,
  }) as const satisfies SchedulerTaskAuthorityEntry;

export const SCHEDULER_TASK_AUTHORITY = {
  "caseLaw.reconcileAbsorptionHolds": platform(
    "case-law-absorption-holds.ts",
    "Completes supplement absorptions in the public legal corpus.",
  ),
  "caseLaw.reconcileClaimedErasures": platform(
    "case-law-publisher-removals.ts",
    "Completes accepted erasures in the public legal corpus.",
  ),
  "caseLaw.reconcilePublisherRemovals": platform(
    "case-law-publisher-removals.ts",
    "Reconciles publisher removals in the public legal corpus.",
  ),
  "actions.sweepCosts": platform(
    "action-cost-retention.ts",
    "Retention sweep of usage records past their window.",
  ),
  "agentClients.backfillStorage": platform(
    "agent-client-storage-backfill.ts",
    "Storage migration of client credentials.",
  ),
  "audit.purgeSystemRuns": platform(
    "system-audit-retention.ts",
    "Retention sweep of system audit runs.",
  ),
  "auth.sweepRegistrations": platform(
    "registration-retention.ts",
    "Retention sweep of registration records.",
  ),
  "backfill.emitHeartbeat": platform(
    "backfill-heartbeat.ts",
    "Reports backfill state from scheduler rows.",
  ),
  "bilingualTranslations.reconcileQueuedRuns": platform(
    "bilingual-run-reconcile.ts",
    "Hands queued runs back to their queue, whose worker resolves the requester's run actor.",
  ),
  "caseLaw.backfillListingOnly": platform(
    "case-law-listing-only-backfill.ts",
    "Public legal corpus maintenance.",
  ),
  "caseLaw.backfillParsedInputState": platform(
    "case-law-parsed-input-state-backfill.ts",
    "Public legal corpus maintenance.",
  ),
  "caseLaw.backfillProvisionState": platform(
    "case-law-provision-state-backfill.ts",
    "Public legal corpus maintenance.",
  ),
  "caseLaw.backfillRedactionTombstonePages": platform(
    "case-law-redaction-tombstone-backfill.ts",
    "Public legal corpus maintenance.",
  ),
  "caseLaw.censusRawObjects": platform(
    "case-law-raw-storage.ts",
    "Public legal corpus storage census.",
  ),
  "caseLaw.refreshCoverage": platform(
    "case-law-coverage-refresh.ts",
    "Precomputes the public legal corpus coverage summary.",
  ),
  "caseLaw.reportFreshness": platform(
    "case-law-freshness-report.ts",
    "Reports public legal corpus freshness metrics.",
  ),
  "caseLaw.reconcileCorpusUploadIntents": platform(
    "case-law-corpus-upload-cleanup.ts",
    "Public legal corpus upload cleanup.",
  ),
  "caseLaw.reconcileRawRows": platform(
    "case-law-raw-storage.ts",
    "Public legal corpus storage reconciliation.",
  ),
  "caseLaw.reconcileDecisionIdentifiers": platform(
    "case-law-decision-identifier-reconciliation.ts",
    "Public legal corpus identifier reconciliation.",
  ),
  "caseLaw.reconcileRawSweeps": platform(
    "case-law-raw-storage.ts",
    "Public legal corpus storage reconciliation.",
  ),
  "caseLaw.foldPopulationCounts": platform(
    "case-law-population-fold.ts",
    "Folds public legal corpus population deltas under the load governor.",
  ),
  "caseLaw.seedCalendarCounts": platform(
    "case-law-calendar-seed.ts",
    "Seeds public legal corpus calendar counts under the load governor.",
  ),
  "caseLaw.seedPopulationCounts": platform(
    "case-law-population-seed.ts",
    "Seeds public legal corpus population counts under the load governor.",
  ),
  "caseLaw.foldSitemapTouches": platform(
    "case-law-sitemap-touch-fold.ts",
    "Folds public legal corpus sitemap touches under the load governor.",
  ),
  "caseLaw.renderSitemapShardFiles": platform(
    "case-law-sitemap-shard-files.ts",
    "Renders public legal corpus sitemap files under the load governor.",
  ),
  "caseLaw.reopenRefusedCopies": platform(
    "case-law-refused-copy-reopen.ts",
    "Hands public legal corpus decisions without a readable copy back to the document queue under the load governor.",
  ),
  "caseLaw.mirrorSourceRedistribution": platform(
    "case-law-source-redistribution-mirror.ts",
    "Mirrors public legal corpus source policy onto decisions under the load governor.",
  ),
  "caseLaw.drainCitationHostReopens": platform(
    "case-law-citation-host-reopen-drain.ts",
    "Decides the public legal corpus citations of hosts queued for another pass, under the load governor.",
  ),
  "caseLaw.drainCitationKeyReopens": platform(
    "case-law-citation-key-reopen-drain.ts",
    "Reopens citations for public legal corpus keys under the load governor.",
  ),
  "caseLaw.refreshSitemapShards": platform(
    "case-law-sitemap-shard-refresh.ts",
    "Public legal corpus sitemap.",
  ),
  "caseLaw.refreshSourceArrivals": platform(
    "case-law-source-arrivals-refresh.ts",
    "Public legal corpus aggregates.",
  ),
  "chat.compactThreads": {
    authority: "member-run",
    module: `${TASKS}/chat-thread-compactor.ts`,
    runActor: {
      module: `${TASKS}/chat-thread-compactor.ts`,
      resolver: "holdMemberAccessOnTx",
    },
    reason:
      "Summarizes a thread for its owner, holding the owner's current membership for every read and write.",
  },
  "chat.reapOwnerlessTurns": platform(
    "chat-turn-reaper.ts",
    "Ends chat turns whose lease expired; reads no content.",
  ),
  "chat.sendLimitReminders": platform(
    "chat-limit-reminders.ts",
    "Files the reminders members asked for when their agent's usage limit resets; reads ids and times only.",
  ),
  "chat.purgeSecrets": platform(
    "chat-secret-retention.ts",
    "Clears expired encrypted chat payloads while retaining request receipts.",
  ),
  "chat.sweepCommandReceipts": platform(
    "chat-command-receipt-retention.ts",
    "Retention sweep of chat command receipts; reads ids and times only.",
  ),
  "chat.sweepSubagentRuns": platform(
    "chat-subagent-run-retention.ts",
    "Retention sweep of chat subagent runs; reads ids and times only.",
  ),
  "chat.sweepRunLogs": platform(
    "chat-run-log-retention.ts",
    "Retention sweep of closed run logs.",
  ),
  "corpusIndex.backfillJobDetail": platform(
    "corpus-index-job-detail-backfill.ts",
    "Public legal corpus index bookkeeping.",
  ),
  "corpusIndex.pruneCancelledIntents": platform(
    "corpus-projection-intent-retention.ts",
    "Public legal corpus index cancelled revision retention.",
  ),
  "corpusIndex.pruneChangeLog": platform(
    "corpus-change-log-prune.ts",
    "Public legal corpus change log retention.",
  ),
  "corpusIndex.sweepSupersededRevisions": platform(
    "corpus-projection-revision-sweep.ts",
    "Public legal corpus index bookkeeping retention.",
  ),
  "desktopEditSessions.expire": {
    authority: "member-run",
    module: `${TASKS}/desktop-edit-session-expiry.ts`,
    runActor: {
      module: "apps/api/src/handlers/entities/finalize-desktop-edit-session.ts",
      resolver: "holdMemberAccessOnTx",
    },
    reason:
      "Expires stale sessions and holds the creator's current write access when publishing a browser draft.",
  },
  "dictation.deleteKeptTranscripts": platform(
    "kept-transcript-deletion.ts",
    "Deletes transcripts a transcription provider kept; reads provider ids only.",
  ),
  "documentProcessing.dispatchOcr": platform(
    "document-processing-ocr.ts",
    "Hands queued document processing runs to their queue.",
  ),
  "documentProcessing.dispatchNativeExtraction": platform(
    "document-processing-native-extraction.ts",
    "Hands queued native extraction runs to their queue and extracts small ones through the run's own lease, as the worker does.",
  ),
  "documentProcessing.recoverDeadlineScouts": platform(
    "document-deadline-scout-recovery.ts",
    "Hands pending deadline scans to their queue.",
  ),
  "documentReviews.reconcileQueuedRuns": platform(
    "document-review-run-reconcile.ts",
    "Fails stuck runs and hands queued runs back to their queue, whose worker resolves the requester's run actor.",
  ),
  "entityBuffers.reconcileIntents": platform(
    "buffer-intent-reconciliation.ts",
    "Removes stored objects of abandoned writes.",
  ),
  "skillBlindTests.reconcileQueuedRuns": platform(
    "skill-blind-test-reconcile.ts",
    "Fails stuck tests and hands queued tests back to their queue, whose worker resolves the author's run actor.",
  ),
  "skillBlindTests.sweepExpired": platform(
    "skill-blind-test-retention.ts",
    "Deletes blind tests past their expiry or without their skill, unless a legal hold retains them.",
  ),
  "contacts.sweepExtractionUploads": platform(
    "contact-extraction-upload-sweep.ts",
    "Removes expired contact extraction uploads.",
  ),
  "fileComparisons.sweepExpired": platform(
    "file-comparison-sweep.ts",
    "Removes expired comparison uploads.",
  ),
  "files.reconcileReservations": platform(
    "organization-file-reservation-reconcile.ts",
    "Settles abandoned storage reservations of an organization.",
  ),
  "files.repairDerivatives": platform(
    "file-derivative-repair.ts",
    "Hands stuck renditions back to the derivatives queue.",
  ),
  "flow.run": {
    authority: "member-run",
    module: `${TASKS}/flow-run.ts`,
    runActor: {
      module: "apps/api/src/lib/flows/start-automated-flow-run.ts",
      resolver: "resolveMemberAuthorization",
    },
    reason:
      "Starts a scheduled flow as its author, after checking the author's access to the workspace.",
  },
  "flows.reconcileOrphanRuns": platform(
    "flow-run-orphan-reconcile.ts",
    "Hands stalled flow runs back to their queue.",
  ),
  "flows.reconcileSchedules": platform(
    "flow-schedule-reconcile.ts",
    "Writes and removes the scheduler rows of flows from what each flow says; starts no run.",
  ),
  "emailDeliverability.receive": platform(
    "email-deliverability-receive.ts",
    "Applies the mail provider's bounce and complaint events to the accounts whose addresses they name; stores only whether each address is deliverable.",
  ),
  "inboundMail.receive": platform(
    "inbound-mail-receive.ts",
    "Drains the platform's inbound mail queue across organizations; each delivery is filed only after its recipient token resolves the matter and the sender's current access is rechecked.",
  ),
  "infosoud.syncTrackedCases": platform(
    "infosoud.ts",
    "Imports public court events into the workspace that tracks the case; reads no member content.",
  ),
  "legislation.backfillExpressionIds": platform(
    "legislation-expression-id-backfill.ts",
    "Public legal corpus maintenance.",
  ),
  "legislation.refreshFacetCounts": platform(
    "legislation-facet-refresh.ts",
    "Public legal corpus aggregates.",
  ),
  "legislation.refreshSitemapShards": platform(
    "statute-sitemap-shard-refresh.ts",
    "Public legal corpus sitemap.",
  ),
  "legalHolds.finishMatterDeletions": platform(
    "matter-deletion-finish.ts",
    "Deletes the records of already deleted matters once no legal hold retains them; reads ids only.",
  ),
  "library.recountUsage": platform(
    "library-usage-recount.ts",
    "Derives library usage counts from usage rows and purges expired ones; reads ids, kinds and times only.",
  ),
  "listVerifications.reconcileQueuedRuns": platform(
    "list-verification-run-reconcile.ts",
    "Fails stuck runs and hands queued runs back to their queue, whose worker resolves the requester's run actor.",
  ),
  "memory.curator": platform(
    "memory-curator.ts",
    "Ages memories by their timestamps, recorded as a service.",
  ),
  "memory.extractor": {
    authority: "member-run",
    module: `${TASKS}/memory-extractor.ts`,
    runActor: {
      module: `${TASKS}/memory-extractor.ts`,
      resolver: "createRootRunActor",
    },
    reason:
      "Reads a thread owner's compacted chat and stores memory suggestions attributed to that owner, as that owner's run actor.",
  },
  "observability.checkDataInvariants": platform(
    "data-invariants.ts",
    "Reads tenant-spanning aggregate counts to judge pipeline output.",
  ),
  "organizations.recordMissingAccessStates": platform(
    "organization-access-state-reconcile.ts",
    "Records organization access state.",
  ),
  "owedWork.run": platform(
    "owed-work.ts",
    "Does the work a committed write recorded, inside the organization and matter that record names.",
  ),
  "reviewOrganization.reset": platform(
    "review-organization-reset.ts",
    "Resets the configured restricted review organization; each run first proves its only member is the configured review account.",
  ),
  "dataExports.maintain": platform(
    "data-export-maintenance.ts",
    "Marks exports past their expiry as expired (the bucket lifecycle deletes their files) and resumes or fails stalled runs; queued exports are handed back to their queue, whose worker reads as the requester's membership.",
  ),
  "reportExports.reconcileQueued": platform(
    "report-export-reconcile.ts",
    "Recovers stuck exports and hands queued ones back to their queue, whose worker resolves the requester's run actor.",
  ),
  "requests.sweepReceipts": platform(
    "request-receipt-retention.ts",
    "Retention sweep of expired technical request receipts under each receipt's organization and user scope.",
  ),
  "sanctions.backfillMonitoring": platform(
    "sanctions-monitoring-backfill.ts",
    "Refreshes organization-scoped contact coverage after sanctions source changes.",
  ),
  "sanctions.drainMonitoring": platform(
    "sanctions-monitoring.ts",
    "Processes organization-scoped contact screening marks without a member run.",
  ),
  "sharepoint.reconcileWriteRuns": platform(
    "sharepoint-write-run-reconcile.ts",
    "Closes runs that lost their worker, deletes ended ones past their retention, and hands queued ones back to their queue, whose worker resolves the requester's run actor.",
  ),
  "sharepoint.syncPoll": {
    authority: "member-run",
    module: `${TASKS}/sharepoint-sync-poll.ts`,
    runActor: {
      module: `${TASKS}/sharepoint-sync-poll.ts`,
      resolver: "createRootRunActor",
    },
    reason:
      "Reads linked SharePoint files with the connection of the member who keeps each link in sync, as that member's run actor.",
  },
  "softLaw.sync": platform(
    "soft-law-sync.ts",
    "Syncs public regulator guidance from served sources.",
  ),
  "referenceRates.refresh": platform(
    "reference-rates-refresh.ts",
    "Refreshes the public official interest-rate series statutory calculations read.",
  ),
  "sanctions.refreshSources": platform(
    "sanctions-refresh.ts",
    "Refreshes public sanctions lists.",
  ),
  "scheduler.auditPauses": platform(
    "scheduler-pause-audit.ts",
    "Reports overdue scheduler operator pauses.",
  ),
  "scheduler.dispatchBullMq": {
    authority: "org-automation",
    module: "apps/api/src/lib/scheduler/bullmq.ts",
    reason:
      "Dispatches only to registered org-automation queues; refuses member-run and unknown queues before enqueueing.",
  },
  "scheduler.noop": {
    authority: "org-automation",
    module: "apps/api/src/lib/scheduler/registry.ts",
    reason: "Does nothing.",
  },
  "search.repairChatIndex": platform(
    "search-chat-index.ts",
    "Search index maintenance.",
  ),
  "search.repairProjections": platform(
    "search-projection-repair.ts",
    "Search index maintenance.",
  ),
  "search.repairSemanticTimestamps": platform(
    "search-semantic-timestamps.ts",
    "Search index maintenance.",
  ),
  "styleSets.reconcilePackageCleanups": platform(
    "style-set-package-cleanup-reconcile.ts",
    "Hands pending replacement cleanups to their queue and consumes deletion tombstones.",
  ),
  "agentSkills.watchLawChanges": platform(
    "skill-law-watch.ts",
    "Consumes global legislation changes and records signals scoped to the citing skill's organization.",
  ),
  "agentSkills.cleanOriginalObjects": platform(
    "agent-skill-original-cleanup.ts",
    "Erases stored originals of deleted or replaced skill files.",
  ),
  "templates.cleanDeletionObjects": platform(
    "template-deletion-cleanup.ts",
    "Removes stored objects of deleted templates.",
  ),
  "uploads.backfillHeldUploads": platform(
    "held-upload-backfill.ts",
    "Owes the keeping of uploads the organization's holds already retain.",
  ),
  "usage.reconcilePolicySeeds": platform(
    "usage-policy-seed-reconcile.ts",
    "Converges deployment-owned usage policies on the configured seeds.",
  ),
  "usage.redactWebhookEvents": platform(
    "hosted-usage-webhook-retention.ts",
    "Retention redaction of provider events.",
  ),
  "usage.eraseHostedCustomers": platform(
    "hosted-customer-erasure.ts",
    "Erases provider customer records after organization deletion.",
  ),
  "workObligations.attentionScout": platform(
    "work-attention-scout.ts",
    "Emits unassigned organization signals; its session identity decides no visibility.",
  ),
  "workObligations.backfillLegacyTasks": platform(
    "work-obligation-backfill.ts",
    "Data backfill from existing tasks, keeping only current members as assignees.",
  ),
} as const satisfies SchedulerTaskAuthorityRegistry;
