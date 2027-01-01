import { DESKTOP_TIME_ENTRY_BATCH_STATUSES } from "@stll/api-contract/desktop-time-entries";

import {
  scimConnectionBinding,
  scimManagedConnection,
  scimManagedCredential,
} from "@/api/db/auth-schema";
import {
  accountExports,
  agentSkillProposals,
  caseLawCalendarSeedState,
  caseLawDecisionCitationStatsState,
  caseLawPopulationSeedState,
  caseLawReconciliationWalks,
  caseLawReplayBatches,
  caseLawRereadRuns,
  caseLawSitemapDrainProgress,
  chatSubagentRuns,
  chatThreadCompactions,
  chatWaitingCallInputs,
  desktopEditSessions,
  desktopTimeEntryBatches,
  docxSuggestions,
  EU_COMPLETION_STATUSES,
  euCompletionApprovals,
  euCompletionControls,
  euCompletionReceipts,
  folioCollabRooms,
  hostedCustomerErasures,
  invoices,
  invoiceSends,
  legalReaderAnswerMessages,
  libraryCitationOccurrences,
  libraryEditions,
  libraryRevisions,
  librarySourceFiles,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  outboundActions,
  pdfSigningSessions,
  sanctionsEditionFanouts,
  sanctionsMonitoringBackfills,
  sharepointConnections,
  sharepointFileLinks,
  sharepointPushAttempts,
  sharepointSyncConflicts,
  sharepointWriteRuns,
  syntheticSessionControl,
  timeEntries,
  workObligations,
} from "@/api/db/schema";
import { SESSION_SIGN_IN_REVIEW_TRANSITIONS } from "@/api/lib/auth/session-sign-in-review-transitions";
import { CASE_LAW_CITATION_KEY_REOPEN_TRANSITIONS } from "@/api/lib/case-law/citation-key-reopen-transitions";
import { CASE_LAW_CITATION_RESOLUTION_TRANSITIONS } from "@/api/lib/case-law/citation-resolution-transitions";
import { CASE_LAW_REREAD_ITEM_TRANSITIONS } from "@/api/lib/case-law/reread-transitions";
import { DATA_EXPORT_TRANSITIONS } from "@/api/lib/db/data-export-transition-spec";
import {
  FLOW_RUN_STEP_TRANSITIONS_V1,
  FLOW_RUN_TRANSITIONS_V1,
} from "@/api/lib/db/flow-run-transition-spec";
import { FOLIO_COLLAB_TRANSITION_IDENTITIES } from "@/api/lib/db/folio-collab-transition-identities";
import { READER_ANSWER_TRANSITION_IDENTITIES } from "@/api/lib/db/reader-answer-transition-identities";
import { SSO_PENDING_MEMBER_TRANSITIONS } from "@/api/lib/db/sso-provisioning";
import type {
  StatusTable,
  WRITABLE_STATUS_COLUMNS,
} from "@/api/lib/db/status-tables.gen";
import {
  CASE_LAW_RETAINED_EVIDENCE_TRANSITIONS,
  defineFixedLifecycle,
  defineKeyedTransitions,
  defineLifecycle,
  defineScopedTransitions,
  defineTransitions,
} from "@/api/lib/db/transitions";
import type {
  FixedLifecycleSpec,
  LifecycleSpec,
  ScopedTransitionDeclaration,
  TransitionSpec,
} from "@/api/lib/db/transitions";
import {
  DESKTOP_RUNNER_DOCUMENT_CALL_TRANSITIONS,
  DESKTOP_RUNNER_FOLDER_RESTORE_TRANSITIONS,
  DESKTOP_RUNNER_RUN_TRANSITIONS,
} from "@/api/lib/desktop-runner/run-transitions";
import { PROVIDER_WEBHOOK_RESULT_TRANSITIONS } from "@/api/lib/hosted-usage-provider/webhook-result-transitions";
import { REQUEST_IDEMPOTENCY_RECEIPT_TRANSITIONS } from "@/api/lib/idempotency/request-receipt-transition-spec";
import { CORRIGENDUM_TRANSITIONS } from "@/api/lib/legal-search/corrigendum-transitions";
import { WITHDRAWAL_HOLD_TRANSITIONS } from "@/api/lib/legal-search/withdrawal-hold-transitions";
import { LIBRARY_INGESTION_JOB_LIFECYCLE } from "@/api/lib/library/revision-transitions";
import {
  CONTACT_MONITORING_TRANSITIONS,
  FIRM_MONITORING_TRANSITIONS,
  MATCH_MEMBERSHIP_TRANSITIONS,
  MATCH_REVIEW_TRANSITIONS,
  SCREENING_COVERAGE_TRANSITIONS,
} from "@/api/lib/lists/sanctions/monitoring-transition-specs";
import { RECORDING_TRANSCRIPTION_TRANSITIONS } from "@/api/lib/recording-transcription/transitions";
import { SKILL_BLIND_TEST_TRANSITIONS } from "@/api/lib/skill-blind-tests/transitions";
import { DOCUMENT_NAMING_TRANSITIONS } from "@/api/lib/uploads/document-naming/transitions";
import { MATTER_DEADLINE_TRANSITIONS } from "@/api/lib/workspaces/deadlines/transitions";
import { WORKSPACE_TRANSITIONS } from "@/api/lib/workspaces/status-transition";

const SHAREPOINT_CONNECTION_TRANSITIONS = defineTransitions(
  sharepointConnections,
  { connected: ["reconnect_required"], reconnect_required: ["connected"] },
  // A stale refresh failure must not disable a newer credential snapshot.
  { terminal: [], fence: "accessTokenEncrypted" },
);

// What the last check of a synced SharePoint link found. Every move is fenced
// on the link's generation, so a check that read an older link record changes
// nothing; a self-move records a newer remote tag in the same status.
const SHAREPOINT_FILE_LINK_TRANSITIONS = defineTransitions(
  sharepointFileLinks,
  {
    in_sync: [
      "in_sync",
      "remote_ahead",
      "remote_unavailable",
      "access_lost",
      "push_blocked",
      "push_refused",
    ],
    remote_ahead: [
      "in_sync",
      "remote_ahead",
      "remote_unavailable",
      "access_lost",
      "pull_failed",
    ],
    remote_unavailable: ["in_sync", "remote_ahead", "access_lost"],
    access_lost: ["in_sync", "remote_ahead", "remote_unavailable"],
    pull_failed: [
      "in_sync",
      "remote_ahead",
      "remote_unavailable",
      "access_lost",
    ],
    // A push lands (in sync) or meets the file blocked again or changed; a
    // check finds the file gone or out of reach.
    push_blocked: [
      "in_sync",
      "push_blocked",
      "push_refused",
      "remote_unavailable",
      "access_lost",
    ],
    // A refused push recorded its conflict: SharePoint's file is pulled over
    // the refused version, which stays in the document's history.
    push_refused: [
      "in_sync",
      "remote_ahead",
      "remote_unavailable",
      "access_lost",
    ],
  },
  { terminal: [], fence: "generation" },
);

// One write of a document version to its SharePoint file. A refused write may
// be tried again (a lock or throttling ends); a committed one is final.
const SHAREPOINT_PUSH_ATTEMPT_TRANSITIONS = defineTransitions(
  sharepointPushAttempts,
  { started: ["committed", "refused"], refused: ["started"], committed: [] },
  { terminal: ["committed"] },
);

// A refused or overtaken push awaiting a member's choice. Resolving is final; a
// later refusal of the same version opens a new row.
const SHAREPOINT_SYNC_CONFLICT_TRANSITIONS = defineTransitions(
  sharepointSyncConflicts,
  { open: ["resolved"], resolved: [] },
  { terminal: ["resolved"] },
);

// One background write to SharePoint. It is claimed once and never sent again:
// a run whose worker stopped without an answer ends as unknown.
const SHAREPOINT_WRITE_RUN_TRANSITIONS = defineTransitions(
  sharepointWriteRuns,
  {
    queued: ["running", "refused"],
    running: ["completed", "refused", "unknown"],
    completed: [],
    refused: [],
    unknown: [],
  },
  { terminal: ["completed", "refused", "unknown"] },
);

// Each table chooses an ownership category explicitly; new status tables must
// choose a category or declare a managed spec before the total map compiles.
const UNMANAGED_REASONS = {
  authCeremony:
    "Registration lifecycle is owned by the authentication ceremony store.",
  delegatedAuth: "Invitation acceptance and expiry are owned by Better Auth.",
  antiForgery:
    "The state column stores an OAuth anti-forgery token, not a lifecycle.",
  workerRun:
    "Worker-run lifecycle remains with its existing executor pending transition-owner migration.",
  cleanup:
    "Durable cleanup and deletion requests remain with their idempotent retry workers pending migration.",
  projection:
    "Derived index or access state remains with its projection/reconciliation owner pending migration.",
  userWorkflow:
    "User-edited workflow state remains with its command handlers pending migration.",
  userDecision:
    "Approval and suggestion state combines user decisions with domain handlers pending migration.",
  fileLifecycle:
    "Upload, scan, and file-publication state remains with its file lifecycle owner pending migration.",
  configRow:
    "Configuration-row state is maintained by its configuration owner, not a worker-run lifecycle.",
  connection:
    "Connection availability combines credential updates and provider health checks pending migration.",
  externalEntitlement:
    "Provider entitlement state is ordered by external events and generations pending migration.",
  corpusEdition:
    "Corpus-edition activation is coordinated by the ingestion refresh owner pending migration.",
  collaboration:
    "Session and room state remains with its collaboration owner pending migration.",
  coordinatedTimers:
    "Timer state and its entry projection are coordinated by the timer transaction owner pending migration.",
} as const;

// A call to a connected service waits once: asking it again adds a row. The
// server may not update the table, so it writes a move as a replaced row; the
// end of a turn moves its rows in the database.
const CHAT_WAITING_CALL_TRANSITIONS = defineLifecycle({
  table: chatWaitingCallInputs,
  key: "id",
  graphs: {
    state: {
      edges: { waiting: ["taken", "withdrawn"], taken: [], withdrawn: [] },
      terminal: ["taken", "withdrawn"],
    },
  },
  options: {},
});

// A time entry's review lifecycle: a timekeeper submits a draft, an approver
// approves it or returns it to draft, invoicing bills an approved entry and a
// write-off retires one. The review moves go through this spec; invoicing,
// write-off and the matter batch actions are still direct writes in the
// shrinking ledger.
const TIME_ENTRY_TRANSITIONS = defineTransitions(
  timeEntries,
  {
    draft: ["submitted", "approved", "written_off"],
    submitted: ["approved", "draft", "written_off"],
    approved: ["draft", "billed", "written_off"],
    billed: ["approved", "written_off"],
    written_off: ["draft"],
  },
  { terminal: [] },
);

// An invoice's lifecycle. Recorded payments move a finalized or sent invoice
// to paid and back (`lib/billing/invoice-payments`) through this spec;
// finalize, send, revert and void use the same engine. Every move that leaves
// issued states revokes link authority in its transaction.
const INVOICE_TRANSITIONS = defineTransitions(
  invoices,
  {
    draft: ["finalized"],
    finalized: ["draft", "sent", "paid", "void"],
    sent: ["paid", "void"],
    paid: ["finalized", "sent", "void"],
    void: [],
  },
  { terminal: ["void"], invoiceLinkAuthority: "revoke-on-leaving-issued" },
);

// Each email attempt completes once; a resend creates a separate pending row.
const INVOICE_SEND_DELIVERY_TRANSITIONS = defineLifecycle({
  table: invoiceSends,
  key: "id",
  graphs: {
    deliveryStatus: {
      edges: {
        pending: ["delivered", "partial", "failed"],
        delivered: [],
        partial: [],
        failed: [],
      },
      terminal: ["delivered", "partial", "failed"],
    },
  },
});

// A failed attempt retries until its budget is spent; a ready archive expires.
const ACCOUNT_EXPORT_TRANSITIONS = defineTransitions(
  accountExports,
  {
    requested: ["processing", "failed"],
    processing: ["ready", "requested", "failed"],
    ready: ["expired"],
    failed: [],
    expired: [],
  },
  { terminal: ["failed", "expired"] },
);

const OUTBOUND_ACTION_TRANSITIONS = defineScopedTransitions({
  table: outboundActions,
  key: "id",
  scope: [],
  stateColumn: "status",
  edges: {
    pending: ["sending", "discarded"],
    sending: ["sending", "sent", "failed"],
    sent: [],
    failed: [],
    discarded: [],
    expired: [],
  },
  initial: ["pending"],
});

export const FOLIO_COLLAB_SEED_TRANSITIONS = defineScopedTransitions({
  ...FOLIO_COLLAB_TRANSITION_IDENTITIES.FOLIO_COLLAB_SEED_TRANSITIONS,
  table: folioCollabRooms,
  edges: {
    empty: ["empty", "claimed"],
    claimed: ["empty", "claimed", "seeded"],
    seeded: ["empty", "seeded"],
  },
  initial: ["empty"],
});

// Refresh atomically publishes a complete recount; later recounts remain exact.
const DECISION_CITATION_STATS_TRANSITIONS = defineKeyedTransitions({
  table: caseLawDecisionCitationStatsState,
  key: "decisionId",
  edges: { pending: ["exact"], exact: [] },
  options: { terminal: ["exact"] },
});

export const SITEMAP_DRAIN_TRANSITION_IDENTITY = {
  tableName: "caseLawSitemapDrainProgress",
  key: "country",
  scope: ["year", "month"],
  stateColumn: "phase",
} as const;

const SITEMAP_DRAIN_TRANSITIONS = defineScopedTransitions({
  table: caseLawSitemapDrainProgress,
  key: SITEMAP_DRAIN_TRANSITION_IDENTITY.key,
  scope: SITEMAP_DRAIN_TRANSITION_IDENTITY.scope,
  stateColumn: SITEMAP_DRAIN_TRANSITION_IDENTITY.stateColumn,
  edges: {
    draining: ["awaiting_visibility"],
    awaiting_visibility: ["draining"],
  },
  initial: ["draining"],
});

// The calendar seed scans every source, folds its queued deltas, then
// completes, as the population seed does.
const CASE_LAW_CALENDAR_SEED_TRANSITIONS = defineScopedTransitions({
  table: caseLawCalendarSeedState,
  key: "slot",
  scope: [],
  stateColumn: "phase",
  edges: {
    scan: ["fold", "complete"],
    fold: ["complete"],
    complete: [],
  },
  initial: ["scan"],
});

// The population seed scans every source, folds its queued deltas, then
// completes; one call may finish the scan and the fold together.
const CASE_LAW_POPULATION_SEED_TRANSITIONS = defineScopedTransitions({
  table: caseLawPopulationSeedState,
  key: "slot",
  scope: [],
  stateColumn: "phase",
  edges: {
    scan: ["fold", "complete"],
    fold: ["complete"],
    complete: [],
  },
  initial: ["scan"],
});

// Readmission and recovery move the attempt and receipt status atomically.
// Legacy replay writers remain in the shrinking direct-write ledger.
const CASE_LAW_REPLAY_BATCH_TRANSITIONS = defineLifecycle({
  table: caseLawReplayBatches,
  key: "id",
  graphs: {
    status: {
      edges: {
        reserved: [
          "completed",
          "blocked",
          "superseded",
          "retry-exhausted",
          "retry-terminal",
        ],
        "retry-exhausted": ["reserved", "superseded"],
        "retry-terminal": [],
        completed: ["reserved", "retry-terminal"],
        superseded: ["reserved", "retry-terminal"],
        failed: [],
        // Only a rejection under an older shared rule can be readmitted.
        blocked: ["reserved", "retry-terminal"],
      },
      terminal: ["retry-terminal", "failed"],
    },
    attemptState: {
      edges: { idle: ["picked-up"], "picked-up": ["idle"] },
      terminal: [],
    },
  },
});

const READER_ANSWER_MESSAGE_TRANSITIONS = defineScopedTransitions({
  ...READER_ANSWER_TRANSITION_IDENTITIES.READER_ANSWER_MESSAGE_TRANSITIONS,
  table: legalReaderAnswerMessages,
  edges: { streaming: ["complete", "failed"], complete: [], failed: [] },
  initial: ["streaming", "complete"],
});

const CHAT_THREAD_COMPACTION_TRANSITIONS = defineScopedTransitions({
  table: chatThreadCompactions,
  key: "id",
  scope: [],
  stateColumn: "status",
  edges: { active: ["stale"], stale: [] },
  initial: ["active"],
  options: {
    stateIndependentColumns: [
      "deltaCursor",
      "modelProvider",
      "modelId",
      "memoryExtractedAt",
      "memoryExtractionAttemptedAt",
      "memoryExtractionOrganizationId",
      "memoryExtractionConsentAt",
    ],
  },
});

const DESKTOP_EDIT_SESSION_TRANSITIONS = defineTransitions(
  desktopEditSessions,
  {
    open: ["finalized", "cancelled", "revoked", "expired"],
    finalized: [],
    cancelled: [],
    revoked: [],
    expired: [],
  },
  { terminal: ["finalized", "cancelled", "revoked", "expired"] },
);

// A decision can be taken back. Publishing a draft goes through this spec; the
// single decisions are still direct writes in the shrinking ledger.
const DOCX_SUGGESTION_TRANSITIONS = defineTransitions(
  docxSuggestions,
  {
    pending: ["accepted", "rejected"],
    accepted: ["pending"],
    rejected: ["pending"],
  },
  { terminal: [] },
);

const PDF_SIGNING_SESSION_TRANSITIONS = defineTransitions(
  pdfSigningSessions,
  { open: ["finalized", "cancelled"], finalized: [], cancelled: [] },
  { terminal: ["finalized", "cancelled"] },
);

/**
 * A subagent run is `running` while one turn holds it and settles into how
 * it ended; a later continuation takes it back to `running`. A `running` run
 * is retaken only once its claimant's lease lapsed (the claim's guard), and
 * the lease token fences every settlement to the turn holding it. No status
 * is terminal: retention deletes a run, nothing finishes it for good.
 */
export const CHAT_SUBAGENT_RUN_TRANSITIONS = defineTransitions(
  chatSubagentRuns,
  {
    running: ["completed", "needs_input", "budget_exhausted", "failed"],
    completed: ["running"],
    needs_input: ["running"],
    budget_exhausted: ["running"],
    failed: ["running"],
  },
  {
    terminal: [],
    fence: "leaseToken",
    stateIndependentColumns: ["workspaceId", "modelId"],
  },
);

export const HOSTED_CUSTOMER_ERASURE_TRANSITIONS = defineTransitions(
  hostedCustomerErasures,
  {
    pending: ["erased", "failed"],
    failed: ["erased", "failed"],
    erased: [],
  },
  { terminal: ["erased"] },
);

const DESKTOP_TIME_ENTRY_BATCH_RECEIPT_LIFECYCLE = defineScopedTransitions({
  table: desktopTimeEntryBatches,
  key: "idempotencyKey",
  scope: ["organizationId", "userId"],
  stateColumn: "status",
  edges: { committed: [], cancelled: [] },
  initial: DESKTOP_TIME_ENTRY_BATCH_STATUSES,
});

export const ORGANIZATION_ACCESS_STATE_TRANSITIONS = defineScopedTransitions({
  table: organizationAccessStates,
  key: "organizationId",
  scope: [],
  stateColumn: "state",
  edges: {
    [ORGANIZATION_ACCESS_STATE.selfManagedKeys]: [
      ORGANIZATION_ACCESS_STATE.evaluationPeriod,
      ORGANIZATION_ACCESS_STATE.evaluationEnded,
    ],
    [ORGANIZATION_ACCESS_STATE.evaluationPeriod]: [
      ORGANIZATION_ACCESS_STATE.evaluationEnded,
    ],
    [ORGANIZATION_ACCESS_STATE.evaluationEnded]: [],
  },
  initial: [
    ORGANIZATION_ACCESS_STATE.selfManagedKeys,
    ORGANIZATION_ACCESS_STATE.evaluationPeriod,
  ],
});

const WORK_OBLIGATION_TRANSITIONS = defineKeyedTransitions({
  table: workObligations,
  key: "entityId",
  edges: {
    unassigned: [
      "awaiting_acknowledgement",
      "active",
      "completed",
      "cancelled",
    ],
    awaiting_acknowledgement: [
      "unassigned",
      "active",
      "completed",
      "cancelled",
    ],
    active: [
      "unassigned",
      "awaiting_acknowledgement",
      "completed",
      "cancelled",
    ],
    completed: ["unassigned", "awaiting_acknowledgement", "active"],
    cancelled: ["unassigned", "awaiting_acknowledgement", "active"],
  },
  // Closed obligations can reopen according to their current ownership state.
  options: { terminal: [] },
});

export const SANCTIONS_EDITION_FANOUT_TRANSITIONS = defineLifecycle({
  table: sanctionsEditionFanouts,
  key: "sourceId",
  graphs: {
    status: {
      edges: { pending: ["complete"], complete: ["pending"] },
      terminal: [],
    },
    freshnessStatus: {
      edges: {
        unknown: ["fresh", "unavailable"],
        fresh: ["unavailable"],
        unavailable: ["fresh"],
      },
      terminal: [],
    },
  },
});

export const SANCTIONS_MONITORING_BACKFILL_TRANSITIONS = defineKeyedTransitions(
  {
    table: sanctionsMonitoringBackfills,
    key: "sourceId",
    scope: ["organizationId"],
    edges: { pending: ["complete"], complete: ["pending"] },
    options: { terminal: [], fence: "generation" },
  },
);
// Active receipts settle to any outcome; dry-run settles only fetched work.
// Failed and mirror-repair receipts are readmitted; the rest are final.
const EU_COMPLETION_SETTLEMENTS = EU_COMPLETION_STATUSES.filter(
  (status): status is Exclude<typeof status, "dry-run"> => status !== "dry-run",
);
const EU_COMPLETION_RECEIPT_LIFECYCLE = defineLifecycle({
  table: euCompletionReceipts,
  key: "id",
  graphs: {
    status: {
      edges: {
        pending: EU_COMPLETION_SETTLEMENTS,
        fetched: EU_COMPLETION_STATUSES,
        "failed-backoff": EU_COMPLETION_SETTLEMENTS,
        "publisher-refused": EU_COMPLETION_SETTLEMENTS,
        "superseded-by-crawl": EU_COMPLETION_SETTLEMENTS,
        failed: ["pending", "fetched", "withdrawn"],
        "review-required": ["pending", "fetched"],
        applied: [],
        unchanged: [],
        "dry-run": [],
        "too-large": [],
        "publisher-gone": [],
        withdrawn: [],
      },
      terminal: [
        "applied",
        "unchanged",
        "dry-run",
        "too-large",
        "publisher-gone",
        "withdrawn",
      ],
    },
    // The attempt lease is taken and released around every publisher read.
    attemptState: {
      edges: {
        idle: ["picked-up", "repair"],
        "picked-up": ["idle", "repair"],
        repair: ["idle", "picked-up"],
      },
      terminal: [],
    },
  },
});

const EU_COMPLETION_CONTROL_LIFECYCLE = defineLifecycle({
  table: euCompletionControls,
  key: "key",
  graphs: { state: { edges: { off: ["on"], on: ["off"] }, terminal: [] } },
});

export const SYNTHETIC_SESSION_CONTROL_TRANSITIONS = defineTransitions(
  syntheticSessionControl,
  {
    enabled: ["revoked"],
    revoked: [],
  },
  { terminal: ["revoked"] },
);

// The approval copies its dry-run receipt's outcome as foreign-key proof.
const EU_COMPLETION_APPROVAL_PROOF = defineFixedLifecycle({
  table: euCompletionApprovals,
  column: "proofStatus",
  value: "dry-run",
});

type StatusColumns<TTable extends StatusTable> =
  (typeof WRITABLE_STATUS_COLUMNS)[TTable];

// Each table's decision covers exactly its inventoried lifecycle columns.
type TransitionDecision<TTable extends StatusTable> =
  | { unmanaged: string }
  | {
      scoped: {
        readonly [
          TColumn in StatusColumns<TTable>[number]
        ]: ScopedTransitionDeclaration & {
          readonly stateColumn: TColumn;
        };
      } & Readonly<Record<string, ScopedTransitionDeclaration>>;
    }
  | (StatusColumns<TTable> extends readonly [infer TColumn extends string]
      ? ScopedTransitionDeclaration & { readonly stateColumn: TColumn }
      : never)
  | (StatusColumns<TTable> extends readonly ["status"] ? TransitionSpec : never)
  | LifecycleSpec<StatusColumns<TTable>[number]>
  | (StatusColumns<TTable> extends readonly [infer TColumn extends string]
      ? FixedLifecycleSpec<TColumn>
      : never);

/** Existing domain owners remain explicit until their writers migrate. */

const SCIM_CONNECTION_BINDING_TRANSITIONS = defineLifecycle({
  table: scimConnectionBinding,
  key: "id",
  graphs: {
    decommissionStatus: {
      edges: {
        active: ["reconciling", "complete"],
        reconciling: ["complete"],
        complete: [],
      },
      terminal: ["complete"],
    },
  },
});

const SCIM_MANAGED_CONNECTION_TRANSITIONS = defineTransitions(
  scimManagedConnection,
  {
    active: ["decommissioning", "decommissioned"],
    decommissioning: ["decommissioned"],
    decommissioned: [],
  },
  { terminal: ["decommissioned"] },
);

const SCIM_MANAGED_CREDENTIAL_TRANSITIONS = defineTransitions(
  scimManagedCredential,
  {
    active: ["expired", "revoked", "decommissioned"],
    expired: ["revoked", "decommissioned"],
    revoked: ["decommissioned"],
    decommissioned: [],
  },
  { terminal: ["decommissioned"] },
);

const CASE_LAW_RECONCILIATION_WALK_TRANSITIONS = defineScopedTransitions({
  table: caseLawReconciliationWalks,
  key: "id",
  scope: [],
  stateColumn: "phase",
  edges: {
    listing: ["listing", "verification", "applying"],
    verification: ["verification", "applying"],
    applying: ["applying"],
  },
  initial: ["listing"],
});

const CASE_LAW_REREAD_RUN_TRANSITIONS = defineTransitions(
  caseLawRereadRuns,
  {
    active: ["paused", "completed", "stopped"],
    paused: ["active", "completed", "stopped"],
    completed: [],
    stopped: [],
  },
  {
    terminal: ["completed", "stopped"],
  },
);

export const SKILL_PROPOSAL_TRANSITIONS = defineTransitions(
  agentSkillProposals,
  {
    draft: ["proposed"],
    proposed: ["draft", "accepted", "rejected", "scheduled"],
    scheduled: ["accepted", "stale"],
    accepted: [],
    rejected: [],
    stale: [],
  },
  { terminal: ["accepted", "rejected", "stale"] },
);

export const TRANSITIONS = {
  outboundActions: OUTBOUND_ACTION_TRANSITIONS,
  agentRegistration: { unmanaged: UNMANAGED_REASONS.authCeremony },
  accountDeletionEffectChunks: { unmanaged: UNMANAGED_REASONS.cleanup },
  accountDeletionRequests: { unmanaged: UNMANAGED_REASONS.cleanup },
  accountExports: ACCOUNT_EXPORT_TRANSITIONS,
  agentSkillProposals: SKILL_PROPOSAL_TRANSITIONS,
  aiMemories: { unmanaged: UNMANAGED_REASONS.userDecision },
  auditLogs: { unmanaged: UNMANAGED_REASONS.userDecision },
  bilingualTranslationRows: { unmanaged: UNMANAGED_REASONS.workerRun },
  bilingualTranslationRuns: { unmanaged: UNMANAGED_REASONS.workerRun },
  billingArrangements: { unmanaged: UNMANAGED_REASONS.configRow },
  bufferObjectCleanupIntents: { unmanaged: UNMANAGED_REASONS.cleanup },
  caseLawCitationKeyReopens: CASE_LAW_CITATION_KEY_REOPEN_TRANSITIONS,
  caseLawCitationResolutionCensusRuns: {
    unmanaged: UNMANAGED_REASONS.workerRun,
  },
  caseLawCitations: CASE_LAW_CITATION_RESOLUTION_TRANSITIONS,
  caseLawCorpusUploadIntents: { unmanaged: UNMANAGED_REASONS.fileLifecycle },
  caseLawDecisionIdentifierBackfills: {
    unmanaged: UNMANAGED_REASONS.workerRun,
  },
  caseLawDecisionCitationStatsState: DECISION_CITATION_STATS_TRANSITIONS,
  caseLawDecisions: { unmanaged: UNMANAGED_REASONS.projection },
  caseLawIndexJobs: { unmanaged: UNMANAGED_REASONS.workerRun },
  caseLawIngestionEvents: { unmanaged: UNMANAGED_REASONS.workerRun },
  caseLawIngestionFailureEvidence: CASE_LAW_RETAINED_EVIDENCE_TRANSITIONS,
  caseLawCalendarSeedState: CASE_LAW_CALENDAR_SEED_TRANSITIONS,
  caseLawPopulationSeedState: CASE_LAW_POPULATION_SEED_TRANSITIONS,
  caseLawProvisionCitations: { unmanaged: UNMANAGED_REASONS.projection },
  caseLawProvisionExtractions: { unmanaged: UNMANAGED_REASONS.workerRun },
  caseLawProvisionExtractionScopes: { unmanaged: UNMANAGED_REASONS.workerRun },
  caseLawReconciliationItems: { unmanaged: UNMANAGED_REASONS.projection },
  caseLawReconciliationWalks: CASE_LAW_RECONCILIATION_WALK_TRANSITIONS,
  caseLawReplayBatches: CASE_LAW_REPLAY_BATCH_TRANSITIONS,
  caseLawRereadItems: CASE_LAW_REREAD_ITEM_TRANSITIONS,
  caseLawRereadRuns: CASE_LAW_REREAD_RUN_TRANSITIONS,
  caseLawResearchAnswers: { unmanaged: UNMANAGED_REASONS.workerRun },
  caseLawSearchBackfillFailures: { unmanaged: UNMANAGED_REASONS.workerRun },
  caseLawSitemapDrainProgress: SITEMAP_DRAIN_TRANSITIONS,
  caseLawStatuteCitationCountState: { unmanaged: UNMANAGED_REASONS.projection },
  caseLawWithdrawalHolds: WITHDRAWAL_HOLD_TRANSITIONS,
  chatSubagentRuns: CHAT_SUBAGENT_RUN_TRANSITIONS,
  chatThreadCompactions: CHAT_THREAD_COMPACTION_TRANSITIONS,
  chatTurns: { unmanaged: UNMANAGED_REASONS.workerRun },
  chatWaitingCallInputs: CHAT_WAITING_CALL_TRANSITIONS,
  contactExtractionUploads: { unmanaged: UNMANAGED_REASONS.fileLifecycle },
  contacts: CONTACT_MONITORING_TRANSITIONS,
  corpusIndexGenerations: { unmanaged: UNMANAGED_REASONS.projection },
  corpusIndexGroupEnrollments: { unmanaged: UNMANAGED_REASONS.projection },
  corpusIndexProjectionIntents: { unmanaged: UNMANAGED_REASONS.projection },
  corpusIndexProjectionStates: { unmanaged: UNMANAGED_REASONS.projection },
  correspondence: { unmanaged: UNMANAGED_REASONS.userWorkflow },
  desktopEditSessions: DESKTOP_EDIT_SESSION_TRANSITIONS,
  desktopRunnerDocumentCalls: DESKTOP_RUNNER_DOCUMENT_CALL_TRANSITIONS,
  desktopRunnerFolderRestores: DESKTOP_RUNNER_FOLDER_RESTORE_TRANSITIONS,
  desktopRunnerRuns: DESKTOP_RUNNER_RUN_TRANSITIONS,
  desktopTimeEntryBatches: DESKTOP_TIME_ENTRY_BATCH_RECEIPT_LIFECYCLE,
  documentNamingRuns: DOCUMENT_NAMING_TRANSITIONS,
  documentProcessingRuns: { unmanaged: UNMANAGED_REASONS.workerRun },
  documentReviewFindings: { unmanaged: UNMANAGED_REASONS.userDecision },
  documentReviewRuns: { unmanaged: UNMANAGED_REASONS.workerRun },
  documentTranslationRuns: { unmanaged: UNMANAGED_REASONS.workerRun },
  documentTranslationUnits: { unmanaged: UNMANAGED_REASONS.workerRun },
  docxSuggestions: DOCX_SUGGESTION_TRANSITIONS,
  entities: { unmanaged: UNMANAGED_REASONS.userWorkflow },
  entityDeletionCleanupRequests: { unmanaged: UNMANAGED_REASONS.cleanup },
  entityDeletionEffectChunks: { unmanaged: UNMANAGED_REASONS.cleanup },
  euCompletionApprovals: EU_COMPLETION_APPROVAL_PROOF,
  euCompletionControls: EU_COMPLETION_CONTROL_LIFECYCLE,
  euCompletionReceipts: EU_COMPLETION_RECEIPT_LIFECYCLE,
  expenses: { unmanaged: UNMANAGED_REASONS.userWorkflow },
  extractionRuns: { unmanaged: UNMANAGED_REASONS.workerRun },
  fileComparisonUploads: { unmanaged: UNMANAGED_REASONS.fileLifecycle },
  flowRuns: FLOW_RUN_TRANSITIONS_V1,
  flowRunSteps: FLOW_RUN_STEP_TRANSITIONS_V1,
  folioCollabRooms: FOLIO_COLLAB_SEED_TRANSITIONS,
  hostedCustomerErasures: HOSTED_CUSTOMER_ERASURE_TRANSITIONS,
  hostedUsageWebhookEvents: PROVIDER_WEBHOOK_RESULT_TRANSITIONS,
  invitation: { unmanaged: UNMANAGED_REASONS.delegatedAuth },
  scimConnectionBinding: SCIM_CONNECTION_BINDING_TRANSITIONS,
  scimManagedConnection: SCIM_MANAGED_CONNECTION_TRANSITIONS,
  scimManagedCredential: SCIM_MANAGED_CREDENTIAL_TRANSITIONS,
  invoices: INVOICE_TRANSITIONS,
  invoiceSends: INVOICE_SEND_DELIVERY_TRANSITIONS,
  legalListClaims: { unmanaged: UNMANAGED_REASONS.userWorkflow },
  legalListGenerationCandidates: { unmanaged: UNMANAGED_REASONS.workerRun },
  legalListGenerationRuns: { unmanaged: UNMANAGED_REASONS.workerRun },
  legalListItems: { unmanaged: UNMANAGED_REASONS.userWorkflow },
  legalListItemSources: { unmanaged: UNMANAGED_REASONS.projection },
  legalLists: { unmanaged: UNMANAGED_REASONS.userWorkflow },
  legalListVerificationRuns: { unmanaged: UNMANAGED_REASONS.workerRun },
  legalReaderAnswerMessages: READER_ANSWER_MESSAGE_TRANSITIONS,
  legislationCorrigenda: CORRIGENDUM_TRANSITIONS,
  legislationDocuments: { unmanaged: UNMANAGED_REASONS.projection },
  legislationIndexJobs: { unmanaged: UNMANAGED_REASONS.workerRun },
  matterDeadlines: MATTER_DEADLINE_TRANSITIONS,
  mcpConnectorAuthorizationReviews: {
    unmanaged: UNMANAGED_REASONS.userDecision,
  },
  mcpOAuthState: { unmanaged: UNMANAGED_REASONS.antiForgery },
  mcpUserConnections: { unmanaged: UNMANAGED_REASONS.connection },
  officeFileEvidence: { unmanaged: UNMANAGED_REASONS.workerRun },
  organizationAccessStates: ORGANIZATION_ACCESS_STATE_TRANSITIONS,
  organizationConfiguredAccess: { unmanaged: UNMANAGED_REASONS.projection },
  organizationDataExports: DATA_EXPORT_TRANSITIONS,
  organizationFileObjects: { unmanaged: UNMANAGED_REASONS.fileLifecycle },
  organizationSettings: FIRM_MONITORING_TRANSITIONS,
  organizationSsoPendingMember: SSO_PENDING_MEMBER_TRANSITIONS,
  pdfSigningSessions: PDF_SIGNING_SESSION_TRANSITIONS,
  pendingUploads: { unmanaged: UNMANAGED_REASONS.fileLifecycle },
  playbookDefinitions: { unmanaged: UNMANAGED_REASONS.userDecision },
  properties: { unmanaged: UNMANAGED_REASONS.userWorkflow },
  recordingTranscriptionRuns: RECORDING_TRANSCRIPTION_TRANSITIONS,
  reportExports: { unmanaged: UNMANAGED_REASONS.workerRun },
  requestIdempotencyReceipts: REQUEST_IDEMPOTENCY_RECEIPT_TRANSITIONS,
  sanctionsContactMatches: {
    scoped: {
      state: MATCH_MEMBERSHIP_TRANSITIONS,
      disposition: MATCH_REVIEW_TRANSITIONS,
    },
  },
  libraryCitationOccurrences: defineLifecycle({
    table: libraryCitationOccurrences,
    key: "id",
    graphs: {
      resolutionStatus: {
        edges: {
          unresolved: ["ambiguous", "resolved"],
          ambiguous: ["resolved", "unresolved"],
          resolved: ["resolved", "ambiguous", "unresolved"],
        },
        terminal: [],
      },
    },
    options: {
      stateIndependentColumns: [
        "noteId",
        "targetJurisdiction",
        "targetEli",
        "targetProvisionAnchor",
        "targetDecisionId",
        "targetReferenceLabel",
        // An EU link is resolved with a reason, most detected citations are
        // unresolved without one: the origin and the act decide, not the state.
        "resolutionReason",
        "statedAddress",
        // The day is kept whether or not the wording confirmed the citation.
        "appliedOn",
      ],
    },
  }),
  libraryEditions: defineLifecycle({
    table: libraryEditions,
    key: "id",
    graphs: {
      scanState: {
        edges: {
          unscanned: ["scanned"],
          scanned: [],
        },
        terminal: ["scanned"],
      },
    },
    options: {
      stateIndependentColumns: [
        "editionLabel",
        "publicationYear",
        "publicationPlace",
        "publisher",
        "isbn",
        "isbnKey",
        "primaryActEliOverride",
        "editorialCutoffDate",
        "activeRevisionId",
        "updatedBy",
      ],
    },
  }),
  libraryIngestionJobs: LIBRARY_INGESTION_JOB_LIFECYCLE,
  libraryRevisions: defineLifecycle({
    table: libraryRevisions,
    key: "id",
    graphs: {
      parseStatus: {
        edges: {
          queued: ["processing", "ready", "incomplete", "failed"],
          processing: ["ready", "incomplete", "failed"],
          incomplete: ["processing", "ready", "failed"],
          failed: ["processing", "ready"],
          ready: ["ready"],
        },
        terminal: [],
      },
      citationStatus: {
        edges: {
          pending: ["processing", "ready", "failed"],
          processing: ["ready", "failed"],
          failed: ["processing", "ready"],
          ready: ["processing", "ready"],
        },
        terminal: [],
      },
    },
    options: {
      stateIndependentColumns: [
        "extractorVersion",
        "completenessManifest",
        "errorCode",
        "errorMessage",
      ],
    },
  }),
  librarySourceFiles: defineLifecycle({
    table: librarySourceFiles,
    key: "id",
    graphs: {
      scanState: {
        edges: {
          unscanned: ["scanned"],
          scanned: [],
        },
        terminal: ["scanned"],
      },
    },
    options: {
      stateIndependentColumns: ["derivedMetadata"],
    },
  }),
  sanctionsContactScreenings: SCREENING_COVERAGE_TRANSITIONS,
  sanctionsEditionFanouts: SANCTIONS_EDITION_FANOUT_TRANSITIONS,
  sanctionsMonitoringBackfills: SANCTIONS_MONITORING_BACKFILL_TRANSITIONS,
  sanctionsEditions: { unmanaged: UNMANAGED_REASONS.corpusEdition },
  schedulerJobRuns: { unmanaged: UNMANAGED_REASONS.workerRun },
  scoutRuns: { unmanaged: UNMANAGED_REASONS.workerRun },
  sessionSignIns: SESSION_SIGN_IN_REVIEW_TRANSITIONS,
  sharepointConnections: SHAREPOINT_CONNECTION_TRANSITIONS,
  sharepointFileLinks: SHAREPOINT_FILE_LINK_TRANSITIONS,
  sharepointPushAttempts: SHAREPOINT_PUSH_ATTEMPT_TRANSITIONS,
  sharepointSyncConflicts: SHAREPOINT_SYNC_CONFLICT_TRANSITIONS,
  sharepointWriteRuns: SHAREPOINT_WRITE_RUN_TRANSITIONS,
  sharepointOAuthState: { unmanaged: UNMANAGED_REASONS.antiForgery },
  signals: { unmanaged: UNMANAGED_REASONS.userWorkflow },
  skillBlindTests: SKILL_BLIND_TEST_TRANSITIONS,
  softLawDocumentLocators: { unmanaged: UNMANAGED_REASONS.projection },
  softLawDocuments: { unmanaged: UNMANAGED_REASONS.projection },
  softLawIngestionAttempts: { unmanaged: UNMANAGED_REASONS.workerRun },
  softLawSources: { unmanaged: UNMANAGED_REASONS.workerRun },
  styleSets: { unmanaged: UNMANAGED_REASONS.fileLifecycle },
  syntheticSessionControl: SYNTHETIC_SESSION_CONTROL_TRANSITIONS,
  templateDeletionCleanupRequests: { unmanaged: UNMANAGED_REASONS.cleanup },
  templateFills: { unmanaged: UNMANAGED_REASONS.workerRun },
  templatePersistenceRequests: { unmanaged: UNMANAGED_REASONS.cleanup },
  templates: { unmanaged: UNMANAGED_REASONS.fileLifecycle },
  templateVersions: { unmanaged: UNMANAGED_REASONS.fileLifecycle },
  timeEntries: TIME_ENTRY_TRANSITIONS,
  timeEntrySuggestions: { unmanaged: UNMANAGED_REASONS.userDecision },
  timeEntryTimerStates: { unmanaged: UNMANAGED_REASONS.projection },
  timeTimers: { unmanaged: UNMANAGED_REASONS.coordinatedTimers },
  usageEntitlements: { unmanaged: UNMANAGED_REASONS.externalEntitlement },
  workObligations: WORK_OBLIGATION_TRANSITIONS,
  workspaces: WORKSPACE_TRANSITIONS,
} as const satisfies {
  [TTable in StatusTable]: TransitionDecision<TTable>;
} & {
  contacts: typeof CONTACT_MONITORING_TRANSITIONS;
  organizationSettings: typeof FIRM_MONITORING_TRANSITIONS;
};
