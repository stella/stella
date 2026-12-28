// The closed set of system actors: the identities a write takes when no
// member performed it. Two kinds:
//
// - Run actors write one aggregated `system_audit_runs` row per scheduler run
//   that changed something, with the counts their run declares below. Public
//   corpus maintenance, retention sweeps and other jobs with no tenant land
//   here, because `audit_logs` is keyed by organization.
// - Tenant actors stamp `audit_logs.user_id` on per-organization events whose
//   change no member made (memory lifecycle, provider webhooks).
//
// No imports: the require-audit-on-mutation lint rule loads this file.

/** Each run actor with the counts one of its runs reports. */
export const SYSTEM_RUN_ACTOR_COUNTS = {
  "system:data-export-maintenance": ["checkpointedJobs"],
  "system:due-row-walk": ["storedCursors"],
  "system:skill-law-queue-access": ["storedStates"],
  "system:monitoring-session-revoke": [
    "revokedControls",
    "deletedSessions",
    "deletedRoomTokens",
  ],
  "system:operator-activity": ["reads"],
  "system:sanctions-monitoring-fanout": [
    "freshnessQueued",
    "requestedOrganizations",
    "fannedOrganizations",
    "transitions",
  ],
  "system:operator-registrations": [
    "sinceEpochMilliseconds",
    "pageSize",
    "returned",
  ],
  "system:sanctions-refresh": [
    "activated",
    "activatedEntries",
    "unchanged",
    "held",
    "failed",
  ],
  "system:case-law-sitemap-refresh": ["months", "shards"],
  "system:case-law-sitemap-files": ["written", "deleted"],
  "system:statute-sitemap-refresh": ["shards"],
  "system:case-law-coverage-refresh": ["summaries", "countries", "unreadParts"],
  "system:case-law-population-fold": ["deltas", "calendarDeltas"],
  "system:corpus-projection-revision-sweep": ["deletedRevisions"],
  "system:corpus-change-log-prune": ["deletedChanges"],
  "system:corpus-projection-intent-retention": ["deletedIntents"],
  "system:corpus-projection-requeue": ["requeuedCleanups"],
  "system:case-law-population-seed": ["projectedDecisions"],
  "system:case-law-source-redistribution-mirror": [
    "rewrittenDecisions",
    "withdrawnDeclarations",
    "withdrawnIdentifiers",
    "reopenedCitations",
    "queuedHosts",
    "derivedSentenceHosts",
    "mirroredSources",
  ],
  "system:case-law-calendar-seed": ["projectedDecisions"],
  "system:legislation-facet-refresh": ["buckets"],
  "system:legislation-version-changes": ["summaries"],
  "system:legislation-window-close": ["closedVersions"],
  "system:case-law-source-arrivals-refresh": ["sources"],
  "system:case-law-raw-storage": [
    "sweptPrefixes",
    "failedSweeps",
    "migratedRows",
    "queuedSweeps",
  ],
  "system:registration-retention": [
    "handoffs",
    "verifications",
    "assertions",
    "replays",
    "registrations",
    "clients",
    "budgets",
    "securityEmails",
  ],
  "system:usage-webhook-retention": ["redactedEvents"],
  "system:usage-policy-seeds": ["inserted", "updated", "hidden", "deactivated"],
  "system:library-usage-recount": ["recountedItems", "purgedUses"],
  "system:hosted-customer-erasure": [
    "claimed",
    "erased",
    "failed",
    "terminalFailures",
  ],
  "system:contact-extraction-upload-sweep": ["sweptUploads"],
  "system:file-comparison-sweep": ["sweptUploads"],
  "system:corpus-index-job-detail-backfill": ["movedJobs"],
  "system:case-law-parsed-input-state-backfill": ["updatedDecisions"],
  "system:case-law-listing-only-backfill": ["updatedDecisions"],
  "system:case-law-refused-copy-reopen": ["reopenedDecisions"],
  "system:legislation-expression-id-backfill": ["claimedDocuments"],
  "system:search-history-country-repair": ["classified", "unclassifiable"],
  "system:audit-retention": ["deletedRuns"],
  "system:case-law-reread": [
    "written",
    "restored",
    "writtenLinks",
    "writtenReviews",
    "removedLinks",
    "removedReviews",
  ],
  "system:case-law-review-reconcile": [
    "removedReviews",
    "writtenReviews",
    "resolvedReviews",
    "extractionVersions",
  ],
  "system:case-law-citation-form-repair": ["attempted", "applied", "skipped"],
  "system:case-law-reconciliation-continuation": [
    "started",
    "staged",
    "held",
    "resumed",
    "removed",
  ],
  "system:case-law-reconciliation-rollover": ["reserved", "removed"],
  "system:case-law-publisher-refusal": ["updatedSources"],
  "system:case-law-parked-retry-deferral": ["deferredItems"],
  "system:case-law-reconciliation-listing-write": ["writtenItems"],
  "system:case-law-provision-admission": ["changedScopes", "appliedRevisions"],
  "system:case-law-canary-presence": ["stampedDecisions"],
  "system:case-law-citation-reopen": ["reopenedCitations"],
  "system:case-law-citation-host-reopen-drain": [
    "reopenedCitations",
    "settledCitations",
    "drainedHosts",
    "failedHosts",
  ],
  "system:case-law-citation-key-reopen-drain": [
    "reopenedCitations",
    "settledCitations",
    "drainedKeys",
    "failedKeys",
  ],
  "system:case-law-citation-rule-clear": ["clearedRules"],
  "system:case-law-isir-strike-off": [
    "fencedProceedings",
    "removedEvidence",
    "withdrawnAliases",
    "withdrawnIdentities",
  ],
  "system:case-law-isir-attachment-raw": [
    "ownedKeys",
    "sweptKeys",
    "scannedPages",
  ],
  "system:case-law-evidence-retry-accounting": ["initialized", "updated"],
  "system:case-law-retained-evidence-transition": ["updated", "superseded"],
  "system:case-law-background-replay": [
    "attempted",
    "applied",
    "blocked",
    "failed",
  ],
  "system:review-organization-reset": [
    "deletedMatters",
    "deletedContacts",
    "deletedClauses",
    "deletedTemplates",
    "deletedPlaybooks",
    "sweptRows",
    "failedDeletes",
    "seededContacts",
    "seededMatters",
    "seededDocuments",
    "seededTasks",
    "seededTimeEntries",
    "seededClauses",
    "seededTemplates",
    "seededPlaybooks",
    "seededRateTables",
    "enabledTimeBilling",
    "seedFailed",
  ],
  "system:eu-corpus-completion": [
    "attempted",
    "applied",
    "unchanged",
    "reviewRequired",
    "failed",
  ],
  "system:eu-soft-law-ingestion": ["sourcesRegistered"],
  "system:corpus-generation-operator": ["registered", "promoted", "demoted"],
  "system:corpus-generation-retire": [
    "retired",
    "deletedIndexes",
    "deletedStates",
    "deletedIntents",
    "deletedDeleteTasks",
    "deletedRevisions",
  ],
  "system:corpus-index-route-mode": ["eraseOnly"],
  "system:partner-client-operator": ["created", "rotated", "disabled"],
} as const satisfies Record<`system:${string}`, readonly string[]>;

export type SystemRunActor = keyof typeof SYSTEM_RUN_ACTOR_COUNTS;

export const isSystemRunActor = (value: string): value is SystemRunActor =>
  Object.hasOwn(SYSTEM_RUN_ACTOR_COUNTS, value);

/** What one run of `A` changed, by the counts its actor declares. */
export type SystemAuditCounts<A extends SystemRunActor> = Readonly<
  Record<(typeof SYSTEM_RUN_ACTOR_COUNTS)[A][number], number>
>;

/** The records one run row names at most, as the database CHECK enforces. */
export const SYSTEM_AUDIT_CHANGED_IDS_MAX = 10_000;

/** Actors stamped on organization audit rows no member performed. */
export const TENANT_SYSTEM_ACTOR = {
  serviceClientOperator: "system:service-client-operator",
  reviewAccountOperator: "system:review-account-operator",
  serviceClient: "system:service-client",
  folioCollaborationRecovery: "system:folio-collaboration-recovery",
  sanctionsMonitoringDrain: "system:sanctions-monitoring-drain",
  sanctionsMonitoringBackfill: "system:sanctions-monitoring-backfill",
  skillLawWatch: "system:skill-law-watch",
  accountDeletionFinish: "system:account-deletion-finish",
  keptQueuedMessages: "system:kept-queued-messages",
  matterDeletionFinish: "system:matter-deletion-finish",
  memoryCurator: "system:memory-curator",
  memoryExtractor: "system:memory-extractor",
  usageProvider: "system:usage-provider",
  uploadedMail: "system:uploaded-mail",
  scimDirectory: "system:scim-directory",
} as const;

/** The shape the database CHECK enforces on `system_audit_runs.actor`. */
export const SYSTEM_ACTOR_PATTERN = /^system:[a-z][a-z0-9-]*$/u;
