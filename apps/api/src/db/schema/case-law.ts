import { eq, getColumns, inArray } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";
import type { ExtraConfigColumn, PgColumn } from "drizzle-orm/pg-core";
import * as p from "drizzle-orm/pg-core";

import {
  CASE_LAW_ANALYSIS_FAILURE_CODES,
  CASE_LAW_ANALYSIS_KEY_SOURCES,
  CASE_LAW_RESEARCH_ANSWER_FAILURE_REASONS,
  CASE_LAW_RESEARCH_ANSWER_STATES,
  CASE_LAW_RESEARCH_ANSWER_TYPES,
} from "@stll/api-contract";
import type { CaseLawResearchColumnTool } from "@stll/api-contract";
import { AI_SETTINGS_FAILURE_KINDS } from "@stll/api-contract/ai-errors";
import type { ExtractionWarnings } from "@stll/api-contract/case-law-extraction-warnings";
import { DECISION_JUDGE_ROLES } from "@stll/api-contract/case-law-judges";
import {
  DECISION_REVIEW_EVIDENCE_STATUSES,
  DECISION_REVIEW_OUTCOMES,
  DECISION_REVIEW_SOURCES,
} from "@stll/api-contract/case-law-reviews";
import type { DecisionReviewLink } from "@stll/api-contract/case-law-reviews";
import {
  DECISION_INSTANCE,
  type DecisionInstance,
} from "@stll/api-contract/decision-instance";
import type { ProviderDiagnostic } from "@stll/api-contract/provider-setup";
import {
  APPLIED_VERSION_BASES,
  STATED_DATE_RELATIONS,
  VERSION_EVIDENCE_KINDS,
} from "@stll/api-contract/provision-applied-version";
import { DECISION_SUPPLEMENT_KINDS } from "@stll/case-law-ingestion-core/decision-supplement-kind";
import type { ReconciliationSlicePage } from "@stll/case-law-ingestion-core/ingestion-types";
import { PORTRAIT_SOURCES } from "@stll/case-law-ingestion-core/judges-consts";
import type { JudgeExternalRefs } from "@stll/case-law-ingestion-core/judges-consts";
import type {
  SharedTextRuleEvidenceVector,
  SharedTextRuleId,
  SharedTextRuleVersionVector,
} from "@stll/case-law-ingestion-core/shared-text-rule-identity";
import type { SourceRawPartPresence } from "@stll/case-law-ingestion-core/source-raw-envelope";
import {
  DECISION_IDENTIFIER_MAX_LENGTH,
  DECISION_IDENTIFIER_TYPES,
  DECISION_PRIMARY_REFERENCE_TYPES,
  isCitableDecisionIdentifier,
} from "@stll/legal-ast/decision-identifier";
import type { DecisionIdentifierType } from "@stll/legal-ast/decision-identifier";
import { EU_PRIMARY_WORKS } from "@stll/legal-atlas/eu-provision-citations";
import {
  CYCLE_OUTCOME,
  CYCLE_OUTCOMES,
  INGESTION_PAUSE_REASON,
} from "@stll/legal-atlas/ingestion-cycle";

import {
  CASE_LAW_EVIDENCE_RETRY_DUE_INDEX,
  CASE_LAW_LEGACY_REFUSAL_UNCHECKED_INDEX,
  CASE_LAW_SHARED_TEXT_RULE_EPOCH_INDEX,
  storedDecisionSharedTextRuleEpoch,
} from "@/api/db/case-law-parsed-input-state";
import {
  SITEMAP_CONTENT_MONTH_INDEX,
  SITEMAP_LANGUAGE_GROUP_INDEX,
  SITEMAP_MONTH_INDEX,
} from "@/api/db/case-law-sitemap-indexes";
import { CITATION_KINDS } from "@/api/handlers/case-law/citation-kind-values";
import {
  CITATION_AMBIGUITY_SHAPES,
  CITATION_CENSUS_ROW_KINDS,
  CITATION_CENSUS_RULE_BUCKETS,
  CITATION_CENSUS_RUN_STATUSES,
} from "@/api/handlers/case-law/citation-resolution-census-consts";
import { CITATION_SHEET_NUMBER_MAX_LENGTH } from "@/api/handlers/case-law/citation-sheet-number";
import type { CitationKey } from "@/api/handlers/case-law/citations/decision-references";
import type { SliceWalkReason } from "@/api/handlers/case-law/ingestion/reconciliation-plan";
import type { SafeId } from "@/api/lib/branded-types";
import { caseNumberMatchKeySql } from "@/api/lib/case-law/case-number-match-key";
import { CITATION_AUTHORITY_SWEEP_SCOPES } from "@/api/lib/case-law/citation-authority-sweep-scope";
import { CITATION_COURT_COUNTRIES } from "@/api/lib/case-law/citation-court-country";
import { CITATION_DECISION_TYPE_HINTS } from "@/api/lib/case-law/citation-decision-type-hint";
import { citationEvidenceWindowsValidSql } from "@/api/lib/case-law/citation-evidence";
import type { CitationEvidenceWindows } from "@/api/lib/case-law/citation-evidence";
import {
  CITATION_HOST_REOPEN_FAILURES,
  CITATION_HOST_REOPEN_REASONS,
} from "@/api/lib/case-law/citation-host-reopen-consts";
import { citationIdentifierMatchKeyPendingSql } from "@/api/lib/case-law/citation-identifier-match-key";
import {
  CITATION_RESOLUTION_RULES,
  CITATION_RESOLUTION_SCOPES,
  CITATION_RESOLUTION_STATUS,
  CITATION_RESOLUTION_STATUSES,
  CITATION_RULE_REQUIRES_RESOLVED,
  citationReopenableByKeySql,
  effectiveCitationIdentifierTypeSql,
  effectiveCitationIdentifierValueSql,
  settledCitationSql,
  unsettledCitationSql,
} from "@/api/lib/case-law/citation-resolution-status";
import {
  CITATION_DIRECTIONS,
  CITATION_POLARITY_SOURCES,
  CITED_PART,
  CITED_PARTS,
} from "@/api/lib/case-law/citation-vocabulary";
import {
  CENSUS_COUNTED_OUTCOMES,
  CENSUS_OUTCOMES,
  CENSUS_SCOPE_STATUSES,
} from "@/api/lib/case-law/completeness-census-values";
import { courtSentenceRowsSql } from "@/api/lib/case-law/court-sentences-sql";
import { decisionAbsorbedIntoSql } from "@/api/lib/case-law/decision-absorption";
import {
  CASE_LAW_DECISION_COURT_ID_CONSTRAINT,
  DECISION_COURT_ID_MAX_LENGTH,
  decisionCourtIdByCountrySql,
} from "@/api/lib/case-law/decision-court-id-sql";
import {
  DECISION_IDENTIFIER_CLAIM,
  DECISION_IDENTIFIER_CLAIMS,
  type DecisionIdentifierClaim,
} from "@/api/lib/case-law/decision-identifier-claims";
import { CASE_LAW_LISTED_DECISION_TYPE_DATE_INDEX } from "@/api/lib/case-law/decision-type-index";
import { DOCTRINAL_TREATMENTS } from "@/api/lib/case-law/doctrine";
import {
  EVIDENCE_RETRY_CLASS,
  EVIDENCE_RETRY_CLASSES,
  EVIDENCE_RETRY_HOLD_REASONS,
  EVIDENCE_RETRY_STATE,
  EVIDENCE_RETRY_STATES,
} from "@/api/lib/case-law/failure-evidence-retry-values";
import { fallbackDecisionIdentityIndexes } from "@/api/lib/case-law/fallback-decision-identity-index";
import { INGESTION_FAILURE_IDENTITY_KINDS } from "@/api/lib/case-law/ingestion-failure-identity";
import {
  AI_CITATION_REVIEW_ORIGINS,
  CITATION_REVIEW_ORIGIN,
  CITATION_REVIEW_ORIGINS,
  POLARITIES,
  POLARITY,
  POLARITY_RULE_KIND,
  POLARITY_RULE_KINDS,
  REVIEWABLE_POLARITIES,
  RULE_SOURCE,
  RULE_SOURCES,
} from "@/api/lib/case-law/polarity/consts";
import type {
  Polarity,
  ReviewablePolarity,
  RuleSource,
} from "@/api/lib/case-law/polarity/consts";
import { CASE_LAW_PROVISION_SEARCH_INDEX } from "@/api/lib/case-law/provision-search-index";
import {
  publishedCaseLawDecisionFor,
  publishedCaseLawDecisionSqlFor,
  unredactedCaseLawDecisionFor,
} from "@/api/lib/case-law/published-decisions-sql";
import {
  CASE_LAW_LISTED_DATE_INDEXES,
  DECISION_SOURCE_REDISTRIBUTION,
  type DecisionSourceRedistribution,
  listedCaseLawDecisionFor,
  redistributableCaseLawSourceFor,
} from "@/api/lib/case-law/redistribution-sql";
import type {
  CaseLawResearchAnswerRun,
  CaseLawResearchColumnContent,
} from "@/api/lib/case-law/research-answer-types";
import {
  CASE_LAW_SEARCH_CANDIDATE_ROW_BOUND_CONSTRAINT,
  searchCandidateRowWithinBoundsSql,
} from "@/api/lib/case-law/search-candidate-row-bound-sql";
import type { ConstantMap } from "@/api/lib/constant-map";
import {
  CASE_LAW_DECISION_DATE_BOUNDS_CONSTRAINT,
  decisionDateNotBeforeFilingYearSql,
  decisionDateWithinBoundsSql,
} from "@/api/lib/decision-date-bounds-sql";
import {
  CASE_LAW_LIVE_LEGACY_RAW_INDEX,
  liveCaseLawLegacyReferenceSql,
} from "@/api/lib/legal-search/case-law-legacy-reference-sql";
import type { CollectionDocumentPart } from "@/api/lib/legal-search/collection-document-part";
import type { CollectionDocumentPartRead } from "@/api/lib/legal-search/collection-document-part-read";
import { PACK_MEMBER_KINDS } from "@/api/lib/legal-search/corpus-pack";
import {
  HELD_DECISION_MATCH_BASES,
  HELD_DECISION_MATCH_BASIS,
} from "@/api/lib/legal-search/held-decision-attachment-values";
import type {
  HeldDecisionDeclaredIdentifier,
  HeldDecisionMatchEvidence,
} from "@/api/lib/legal-search/held-decision-attachment-values";
import {
  storedObservationHasDetail,
  storedObservationIsListingOnly,
} from "@/api/lib/legal-search/partial-observation-sql";
import { REMOVAL_RETRY_KINDS } from "@/api/lib/legal-search/removal-reconciliation-state";
import type { RemovalCheckpoint } from "@/api/lib/legal-search/removal-reconciliation-state";
import { documentFetchParked } from "@/api/lib/legal-search/sk-document-parking-sql";
import { pendingDeferredDocumentSql } from "@/api/lib/legal-search/sk-document-pending-sql";
import {
  CANNOT_REBUILD_REASONS,
  WITHDRAWAL_HOLD_OWNERS,
  WITHDRAWAL_HOLD_STATE,
  WITHDRAWAL_HOLD_STATES,
} from "@/api/lib/legal-search/withdrawal-hold-state";

import {
  bytea,
  caseLawAnalysisReaderDecisionPolicies,
  caseLawAnalysisReaderPolicies,
  caseLawAnalysisWriterPolicies,
  caseLawAnalysisWriterReadPolicies,
  caseLawIngestionOnlyPolicies,
  citationHostReopenOwnerReadPolicy,
  corpusSampleReaderDecisionPolicies,
  corpusSampleReaderPolicies,
  globalCaseLawPolicies,
  isNotNull,
  isNull,
  jsonb,
  orgPolicies,
  publicCaseLawReaderPolicies,
  publicLawReaderPolicies,
  pUuid,
  safeOrganizationId,
  safeUuid,
  safeWorkspaceId,
  sql,
  stellaPublicLawReader,
  timestamptz,
  tsvector,
  user,
  wsPolicies,
  xid8,
} from "./common";
import type {
  CorpusSourceDescriptor,
  DecisionSection,
  DocumentAst,
  EmptyAst,
  FieldContent,
  PersistedDecisionAnalysis,
} from "./common";
import { workspaces } from "./contacts";
import {
  CASE_LAW_ERASURE_REASON_SQL_VALUES,
  CASE_LAW_INDEX_JOB_OPERATION_SQL_VALUES,
  CORPUS_INDEX_JOB_STATUS_SQL_VALUES,
  CORPUS_INDEX_JOB_SUCCEEDED_CHECKS,
  CORPUS_INDEX_JOB_SUCCEEDED_SQL_VALUE,
} from "./corpus-index-jobs";
import type {
  CaseLawErasureReason,
  CaseLawIndexJobOperation,
  CorpusIndexJobStatus,
} from "./corpus-index-jobs";
/** The declaration the column's `enum` and the CHECK both derive from. */
const CASE_LAW_CORPUS_MIRROR_STATUSES = ["settled", "pending"] as const;

type CaseLawCorpusMirrorStatus =
  (typeof CASE_LAW_CORPUS_MIRROR_STATUSES)[number];

export const CASE_LAW_CORPUS_MIRROR_STATUS = {
  PENDING: "pending",
  SETTLED: "settled",
} as const satisfies ConstantMap<CaseLawCorpusMirrorStatus>;

export const CASE_LAW_CORPUS_UPLOAD_INTENT_STATUSES = [
  "active",
  "cleanup",
] as const;

export const CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS = {
  ACTIVE: CASE_LAW_CORPUS_UPLOAD_INTENT_STATUSES[0],
  CLEANUP: CASE_LAW_CORPUS_UPLOAD_INTENT_STATUSES[1],
} as const;

/**
 * The member kinds a pack reference can name, taken from the pack format
 * itself so a kind cannot exist in a written pack and not in the table that
 * records what references it.
 */
export const CASE_LAW_CORPUS_PACK_MEMBER_KINDS = PACK_MEMBER_KINDS;

const CASE_LAW_CORPUS_PACK_MEMBER_KIND_SQL_VALUES =
  CASE_LAW_CORPUS_PACK_MEMBER_KINDS.map((kind) => sql`${kind}`);

/**
 * Why a location stopped being readable. Only an erasure writes one: an
 * abandoned upload is reclaimed by deleting what it wrote, never by denying
 * addresses a retry re-derives.
 */
export const CASE_LAW_CORPUS_TOMBSTONE_REASONS = [
  "redaction",
  "withdrawal",
] as const;

type CaseLawCorpusTombstoneReason =
  (typeof CASE_LAW_CORPUS_TOMBSTONE_REASONS)[number];

export const CASE_LAW_CORPUS_TOMBSTONE_REASON = {
  REDACTION: "redaction",
  WITHDRAWAL: "withdrawal",
} as const satisfies ConstantMap<CaseLawCorpusTombstoneReason>;

const CASE_LAW_CORPUS_TOMBSTONE_REASON_SQL_VALUES =
  CASE_LAW_CORPUS_TOMBSTONE_REASONS.map((reason) => sql`${reason}`);

/**
 * How a source's reported total was obtained. Not a boolean: a third
 * provenance (an operator-approved import, say) must be able to land as a
 * new member rather than as a second flag.
 *
 * `listing-census` is the sum of what the publisher lists slice by slice,
 * counted by `ingestion/listing-census.ts` where the publisher states no
 * total of its own.
 */
export const SOURCE_TOTAL_ORIGIN = {
  ADAPTER_POLL: "adapter-poll",
  LISTING_CENSUS: "listing-census",
  OPERATOR: "operator",
} as const;

export type SourceTotalOrigin =
  (typeof SOURCE_TOTAL_ORIGIN)[keyof typeof SOURCE_TOTAL_ORIGIN];

/**
 * How a stored-count refresh that reached a due source ended. A source not
 * yet due records nothing: that is the ordinary case.
 */
export const STORED_TOTAL_REFRESH_OUTCOME = {
  /** The count was taken and stored. */
  REFRESHED: "refreshed",
  /** Due, but another source's refresh started within the global spacing. */
  SPACED: "spaced",
  /** The database admission check read the load and did not admit the count. */
  HELD_GATE: "held_gate",
  /** Too little of the refresh's time was left for the count. */
  HELD_DEADLINE: "held_deadline",
  /** Admitted, but the admission no longer held when the claim was taken. */
  HELD_CLAIM: "held_claim",
  /** Claimed, but the count did not finish; the claim's backoff stands. */
  COUNT_FAILED: "count_failed",
  /**
   * The refresh failed before its claim, or the load could not be read to
   * admit it; the previous count stands.
   */
  UNAVAILABLE: "unavailable",
} as const;

export type StoredTotalRefreshOutcome =
  (typeof STORED_TOTAL_REFRESH_OUTCOME)[keyof typeof STORED_TOTAL_REFRESH_OUTCOME];

const CASE_LAW_CORPUS_MIRROR_STATUS_SQL_VALUES =
  CASE_LAW_CORPUS_MIRROR_STATUSES.map((status) => sql.raw(`'${status}'`));

const CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS_SQL_VALUES =
  CASE_LAW_CORPUS_UPLOAD_INTENT_STATUSES.map((status) =>
    sql.raw(`'${status}'`),
  );

const POLARITY_SQL_VALUES = POLARITIES.map((polarity) =>
  sql.raw(`'${polarity}'`),
);

const DOCTRINAL_TREATMENT_SQL_VALUES = DOCTRINAL_TREATMENTS.map((treatment) =>
  sql.raw(`'${treatment}'`),
);

const REVIEWABLE_POLARITY_SQL_VALUES = REVIEWABLE_POLARITIES.map((polarity) =>
  sql.raw(`'${polarity}'`),
);

const CITATION_REVIEW_ORIGIN_SQL_VALUES = CITATION_REVIEW_ORIGINS.map(
  (origin) => sql.raw(`'${origin}'`),
);

const AI_CITATION_REVIEW_ORIGIN_SQL_VALUES = AI_CITATION_REVIEW_ORIGINS.map(
  (origin) => sql.raw(`'${origin}'`),
);

const CITATION_KIND_SQL_VALUES = CITATION_KINDS.map((kind) =>
  sql.raw(`'${kind}'`),
);

const CITATION_DECISION_TYPE_HINT_SQL_VALUES = CITATION_DECISION_TYPE_HINTS.map(
  (hint) => sql.raw(`'${hint}'`),
);

const CITATION_COURT_COUNTRY_SQL_VALUES = CITATION_COURT_COUNTRIES.map(
  (state) => sql.raw(`'${state}'`),
);

const CITATION_RESOLUTION_STATUS_SQL_VALUES = CITATION_RESOLUTION_STATUSES.map(
  (status) => sql.raw(`'${status}'`),
);

const CITATION_RESOLUTION_RULE_SQL_VALUES = CITATION_RESOLUTION_RULES.map(
  (rule) => sql.raw(`'${rule}'`),
);

const PORTRAIT_SOURCE_SQL_VALUES = PORTRAIT_SOURCES.map((source) =>
  sql.raw(`'${source}'`),
);

const DECISION_JUDGE_ROLE_SQL_VALUES = DECISION_JUDGE_ROLES.map((role) =>
  sql.raw(`'${role}'`),
);

export const PROVISION_UNITS = ["section", "article"] as const;

export const PROVISION_WORK_SOURCES = [
  "number",
  "alias",
  "title",
  "definition",
  "carry-over",
] as const;

/**
 * How a stored provision row appears in the text: a `printed` row links the
 * characters its print segment names; a `range-interior` row is a provision
 * a printed range covers without printing it, so it has no segment.
 */
const PROVISION_SPAN_ROLES = ["printed", "range-interior"] as const;

/** What chose the cited act's version: the text itself, or the decision date. */
const PROVISION_SELECTIONS = [
  "text",
  "date-window",
  "misprint-correction",
] as const;

const PROVISION_TARGET_STATUSES = [
  "available",
  "anchor_missing",
  "no_version_for_date",
  "work_not_held",
  "unverified_target",
  "incomplete_versions",
] as const;

export const STATUTE_CITATION_TARGET_TYPES = ["work", "provision"] as const;

export const STATUTE_CITATION_TARGET_TYPE = {
  PROVISION: STATUTE_CITATION_TARGET_TYPES[1],
  WORK: STATUTE_CITATION_TARGET_TYPES[0],
} as const;

export const STATUTE_CITATION_COUNT_STATUSES = ["building", "ready"] as const;

export const STATUTE_CITATION_COUNT_STATUS = {
  BUILDING: STATUTE_CITATION_COUNT_STATUSES[0],
  READY: STATUTE_CITATION_COUNT_STATUSES[1],
} as const;

export const STATUTE_CITATION_COUNT_STATE_KEY = "global";

const EU_PRIMARY_WORK_CELEX_SQL_VALUES = Object.values(EU_PRIMARY_WORKS).map(
  ({ celex }) => sql.raw(`'${celex}'`),
);

const PROVISION_UNIT_SQL_VALUES = PROVISION_UNITS.map((unit) =>
  sql.raw(`'${unit}'`),
);

const PROVISION_WORK_SOURCE_SQL_VALUES = PROVISION_WORK_SOURCES.map((source) =>
  sql.raw(`'${source}'`),
);

const PROVISION_SPAN_ROLE_SQL_VALUES = PROVISION_SPAN_ROLES.map((role) =>
  sql.raw(`'${role}'`),
);

const PROVISION_SELECTION_SQL_VALUES = PROVISION_SELECTIONS.map((selection) =>
  sql.raw(`'${selection}'`),
);

const PROVISION_TARGET_STATUS_SQL_VALUES = PROVISION_TARGET_STATUSES.map(
  (status) => sql.raw(`'${status}'`),
);

const STATUTE_CITATION_TARGET_TYPE_SQL_VALUES =
  STATUTE_CITATION_TARGET_TYPES.map((type) => sql.raw(`'${type}'`));

const STATUTE_CITATION_COUNT_STATUS_SQL_VALUES =
  STATUTE_CITATION_COUNT_STATUSES.map((status) => sql.raw(`'${status}'`));

const CITATION_RESOLUTION_SCOPE_SQL_VALUES = CITATION_RESOLUTION_SCOPES.map(
  (scope) => sql.raw(`'${scope}'`),
);

const CITATION_AUTHORITY_SWEEP_SCOPE_SQL_VALUES =
  CITATION_AUTHORITY_SWEEP_SCOPES.map((scope) => sql.raw(`'${scope}'`));

const RULE_SOURCE_SQL_VALUES = RULE_SOURCES.map((source) =>
  sql.raw(`'${source}'`),
);

const DECISION_IDENTIFIER_TYPE_SQL_VALUES = Object.values(
  DECISION_IDENTIFIER_TYPES,
).map((type) => sql.raw(`'${type}'`));

const CITABLE_IDENTIFIER_TYPE_SQL_VALUES = Object.values(
  DECISION_IDENTIFIER_TYPES,
)
  .filter(isCitableDecisionIdentifier)
  .map((type) => sql.raw(`'${type}'`));

const DECISION_PRIMARY_REFERENCE_TYPE_SQL_VALUES =
  DECISION_PRIMARY_REFERENCE_TYPES.map((type) => sql.raw(`'${type}'`));

const CASE_LAW_SOURCE_LEASE_PURPOSES = ["ingestion", "decision-merge"] as const;
const CASE_LAW_SOURCE_LEASE_PURPOSE_SQL_VALUES =
  CASE_LAW_SOURCE_LEASE_PURPOSES.map((purpose) => sql.raw(`'${purpose}'`));

export const caseLawSources = p.pgTable(
  "case_law_sources",
  {
    id: pUuid<"caseLawSource">().primaryKey(),
    adapterKey: p.varchar("adapter_key", { length: 64 }).notNull(),
    name: p.varchar({ length: 256 }).notNull(),
    enabled: p.boolean().default(true).notNull(),
    syncCursor: p.text("sync_cursor"),
    /** Weekly publisher-removal checkpoint; null begins the next bounded cycle. */
    removalCheckpoint: jsonb("removal_checkpoint").$type<RemovalCheckpoint>(),
    /**
     * The transaction of the latest removal that discarded this source's
     * weekly arrivals. A recount whose start snapshot cannot see it may have
     * counted the removed decisions, so it stores no count for the source;
     * null when no removal ever discarded one.
     */
    arrivalsRemovedIn: xid8("arrivals_removed_in"),
    lastSyncAt: timestamptz("last_sync_at"),
    /** An unused recovery proof from a committed complete listing checkpoint. */
    lastCompleteListingAt: timestamptz("last_complete_listing_at"),
    /**
     * The publisher snapshot day the source's last completed bulk import
     * read. Null for a crawl adapter and for an import that has not finished
     * a run. It is the import's edition, which the public pages state, so it
     * is public bookkeeping and kept apart from the sync cursor.
     */
    importSnapshotDate: p.date("import_snapshot_date"),
    /** Verified completion record for this source's one-shot identifier pass. */
    decisionIdentifierBackfillVersion: p.varchar(
      "decision_identifier_backfill_version",
      {
        length: 32,
      },
    ),
    observationOrder: p
      .bigint("observation_order", { mode: "bigint" })
      .default(0n)
      .notNull(),
    checkpointObservationOrder: p
      .bigint("checkpoint_observation_order", { mode: "bigint" })
      .default(0n)
      .notNull(),
    ingestionLeaseToken: p.uuid("ingestion_lease_token"),
    ingestionLeaseExpiresAt: timestamptz("ingestion_lease_expires_at"),
    /** A reconciliation owner holds the same source lease as the ordinary crawl. */
    ingestionLeaseReconciliation: p.boolean("ingestion_lease_reconciliation"),
    ingestionLeasePurpose: p
      .text("ingestion_lease_purpose", { enum: CASE_LAW_SOURCE_LEASE_PURPOSES })
      .default("ingestion")
      .notNull(),
    // Advances on every decision-merge claim, so a document writer detects a
    // merge that started and finished while it was not looking.
    decisionMergeEpoch: p
      .bigint("decision_merge_epoch", { mode: "bigint" })
      .default(0n)
      .notNull(),
    config: jsonb().$type<Record<string, unknown>>().default({}),
    /**
     * When each kind of owed reconciliation work last finished an attempt,
     * whatever its result, in epoch milliseconds. Orders the work and owes
     * nothing: the ledger, item and walk rows say what is owed.
     */
    reconciliationAttempts: jsonb("reconciliation_attempts").$type<
      Record<string, number>
    >(),
    // License / redistribution terms. null = legacy source (public
    // court records, treated as redistributable); see corpus-source.ts. A
    // migration-owned trigger validates inserts and descriptor changes while
    // permitting unrelated checkpoint updates on legacy malformed rows.
    descriptor: jsonb().$type<CorpusSourceDescriptor>(),
    /**
     * Advances whenever the descriptor's redistribution policy changes; a
     * migration-owned trigger owns it. With the mirrored epoch below it tells
     * the decisions' mirror of the policy (`source_redistribution`) that a
     * change is unfollowed, including one undone since.
     */
    redistributionEpoch: p
      .bigint("redistribution_epoch", { mode: "number" })
      .default(1)
      .notNull(),
    /**
     * The redistribution epoch every decision of the source mirrors. The
     * mirror job advances it once it has walked the source's decisions.
     */
    redistributionMirroredEpoch: p
      .bigint("redistribution_mirrored_epoch", { mode: "number" })
      .default(0)
      .notNull(),
    /**
     * How many decisions the publisher itself reports holding, with when it
     * was observed and where the number came from. Held-vs-total coverage is
     * otherwise uncomputable for a publisher that exposes no cheap count.
     *
     * The three are one fact and move together — all set or all null. The
     * writer (`ingestion/source-totals.ts`) validates the number at the
     * boundary so a caller gets a usable error; the check constraints below
     * make the half-written states unrepresentable for every other path.
     */
    reportedTotal: p.integer("reported_total"),
    reportedTotalAsOf: timestamptz("reported_total_as_of"),
    reportedTotalOrigin: p
      .varchar("reported_total_origin", { length: 16 })
      .$type<SourceTotalOrigin>(),
    /**
     * Persisted exact count and when it was observed. One gated daily
     * snapshot refreshes it; public requests read this pair.
     *
     * Zero is a real answer here, unlike `reported_total`: a source can be
     * registered and hold nothing yet. The pair is one fact and moves together.
     */
    storedTotal: p.integer("stored_total"),
    storedTotalAsOf: timestamptz("stored_total_as_of"),
    /** Claims and failed refreshes share the same durable interval. */
    storedTotalAttemptedAt: timestamptz("stored_total_attempted_at"),
    /** Durable source phase; overdue refreshes remain queued. */
    storedTotalNextRefreshAt: timestamptz("stored_total_next_refresh_at"),
    /** Unavailable indicators preserve the first hold and its warning slot. */
    storedTotalHeldSince: timestamptz("stored_total_held_since"),
    storedTotalWarnedSlot: timestamptz("stored_total_warned_slot"),
    /**
     * The publisher total's latest read, kept apart from the total itself:
     * a failed read leaves the last good total standing and says since when
     * the publisher's count cannot be read. Written by the total poll on
     * every answer; null before the first one.
     */
    reportedTotalReadAt: timestamptz("reported_total_read_at"),
    /** The first failed read of the current run; null after a good read. */
    reportedTotalUnreadableSince: timestamptz(
      "reported_total_unreadable_since",
    ),
    /** The latest failed read's error tag, for operators; never public. */
    reportedTotalErrorTag: p.varchar("reported_total_error_tag", {
      length: 64,
    }),
    /**
     * How the latest refresh that reached this source ended, and since when
     * every such refresh has ended so. Written only when the outcome changes,
     * so a refresh repeating its outcome costs no write.
     */
    storedTotalLastOutcome: p
      .varchar("stored_total_last_outcome", { length: 32 })
      .$type<StoredTotalRefreshOutcome>(),
    storedTotalLastOutcomeSince: timestamptz("stored_total_last_outcome_since"),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
    updatedAt: timestamptz("updated_at")
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    p.check(
      "case_law_sources_checkpoint_observation_order_monotonic",
      sql`${t.checkpointObservationOrder} <= ${t.observationOrder}`,
    ),
    p.check(
      "case_law_sources_ingestion_lease_pair",
      sql`(${t.ingestionLeaseToken} IS NULL) = (${t.ingestionLeaseExpiresAt} IS NULL)`,
    ),
    p.check(
      "case_law_sources_ingestion_lease_purpose_valid",
      sql`${t.ingestionLeasePurpose} IN (${sql.join(CASE_LAW_SOURCE_LEASE_PURPOSE_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "case_law_sources_reported_total_trio",
      sql`(${t.reportedTotal} IS NULL) = (${t.reportedTotalAsOf} IS NULL)
        AND (${t.reportedTotal} IS NULL) = (${t.reportedTotalOrigin} IS NULL)`,
    ),
    p.check(
      "case_law_sources_reported_total_unreadable_pair",
      sql`(${t.reportedTotalUnreadableSince} IS NULL) = (${t.reportedTotalErrorTag} IS NULL)
        AND (${t.reportedTotalUnreadableSince} IS NULL OR ${t.reportedTotalReadAt} IS NOT NULL)`,
    ),
    p.check(
      "case_law_sources_reported_total_positive",
      sql`${t.reportedTotal} IS NULL OR ${t.reportedTotal} > 0`,
    ),
    p.check(
      "case_law_sources_stored_total_pair",
      sql`(${t.storedTotal} IS NULL) = (${t.storedTotalAsOf} IS NULL)`,
    ),
    // Zero, unlike the reported total's `> 0`: a registered source that holds
    // nothing yet has been counted, and reports nothing held.
    p.check(
      "case_law_sources_stored_total_nonnegative",
      sql`${t.storedTotal} IS NULL OR ${t.storedTotal} >= 0`,
    ),
    // The accepted values are read off SOURCE_TOTAL_ORIGIN rather than
    // re-listed, so a new origin cannot reach the database without also
    // reaching this constraint.
    p.check(
      "case_law_sources_reported_total_origin_allowed",
      sql`${t.reportedTotalOrigin} IS NULL OR ${t.reportedTotalOrigin} IN (${sql.join(
        Object.values(SOURCE_TOTAL_ORIGIN).map((origin) => sql`${origin}`),
        sql`, `,
      )})`,
    ),
    p.check(
      "case_law_sources_stored_total_last_outcome_pair",
      sql`(${t.storedTotalLastOutcome} IS NULL) = (${t.storedTotalLastOutcomeSince} IS NULL)`,
    ),
    p.check(
      "case_law_sources_stored_total_last_outcome_allowed",
      sql`${t.storedTotalLastOutcome} IS NULL OR ${t.storedTotalLastOutcome} IN (${sql.join(
        Object.values(STORED_TOTAL_REFRESH_OUTCOME).map(
          (outcome) => sql`${outcome}`,
        ),
        sql`, `,
      )})`,
    ),
    // Deliberately no CHECK tying `adapter_key` to the adapter registry. The
    // registry is deployment state and the rows are history: a retired adapter
    // leaves a legitimate row behind, and a constraint would either block the
    // retirement or freeze one deployment's registry into the schema. Registry
    // membership is decided at read time instead, where a key with no adapter
    // is reported as unrecognized rather than silently ignored.
    p.uniqueIndex("case_law_sources_adapter_key_idx").on(t.adapterKey),
    ...globalCaseLawPolicies(),
    ...publicCaseLawReaderPolicies(),
    ...caseLawAnalysisWriterReadPolicies(),
  ],
);

/**
 * Jurisdictions ever observed in the case-law corpus.
 *
 * A migration-owned trigger derives this registry from decision writes. Census
 * reads it instead of scanning the multi-million-row decision table merely to
 * rediscover a handful of country codes. Rows are intentionally append-only:
 * an emptied jurisdiction still names an index whose surplus must remain
 * visible to the rollout gate.
 */
export const caseLawCorpusJurisdictions = p.pgTable(
  "case_law_corpus_jurisdictions",
  {
    country: p.varchar({ length: 3 }).primaryKey(),
    firstObservedAt: timestamptz("first_observed_at").defaultNow().notNull(),
  },
  () => [...globalCaseLawPolicies()],
);

// ECLI identity ignores letter case while the column keeps the published spelling.
const ecliUpperIndex = (ecli: PgColumn) =>
  p
    .index("case_law_decisions_ecli_upper_idx")
    .on(sql`upper(${ecli})`)
    .where(isNotNull(ecli));

type ParsedSourceSchemaColumns = {
  id: PgColumn;
  parsedSourceHash: SQLWrapper;
  parsedSourceHashVersion: SQLWrapper;
  parsedSourceRawS3Key: SQLWrapper;
  sourceRawS3Key: SQLWrapper;
};
const parsedSourceComplete = (t: ParsedSourceSchemaColumns) =>
  p.check(
    "case_law_decisions_parsed_source_complete",
    sql`(${t.parsedSourceHash} IS NULL AND ${t.parsedSourceHashVersion} IS NULL AND ${t.parsedSourceRawS3Key} IS NULL) OR (${t.parsedSourceHash} IS NOT NULL AND ${t.parsedSourceHashVersion} IS NOT NULL AND ${t.parsedSourceHashVersion} >= 0 AND ${t.parsedSourceRawS3Key} IS NOT NULL)`,
  );
/** `parsed_input_state`: the parse stored for a decision is of its current input, or not. */
export const PARSED_INPUT_STATES = ["parsed", "unparsed"] as const;
export const PARSED_INPUT_STATE = {
  PARSED: "parsed",
  UNPARSED: "unparsed",
} as const satisfies Record<string, (typeof PARSED_INPUT_STATES)[number]>;
const PARSED_INPUT_STATE_SQL_VALUES = PARSED_INPUT_STATES.map((state) =>
  sql.raw(`'${state}'`),
);
// Added NOT VALID; validated once every row is derived.
const parsedInputStateCheck = (t: { parsedInputState: SQLWrapper }) =>
  p.check(
    "case_law_decisions_parsed_input_state_check",
    sql`${t.parsedInputState} IN (${sql.join(PARSED_INPUT_STATE_SQL_VALUES, sql`, `)})`,
  );
type ReplayPendingIndexColumns = {
  id: PgColumn;
  sourceId: PgColumn;
  parserVersion: PgColumn;
  parsedInputState: PgColumn;
  sourceRawS3Key: SQLWrapper;
  redactedAt: SQLWrapper;
};
// Built online (`CASE_LAW_REPLAY_PENDING_INDEX`): the background replay's lag
// probe answers from it, whatever the source's size.
const replayPendingIndex = (t: ReplayPendingIndexColumns) =>
  p
    .index("case_law_decisions_replay_pending_idx")
    .on(t.sourceId, t.parserVersion, t.parsedInputState, t.id)
    .where(sql`${t.sourceRawS3Key} IS NOT NULL AND ${t.redactedAt} IS NULL`);
const parsedInputStateTableItems = (
  t: ReplayPendingIndexColumns & { sharedTextRuleEpoch: PgColumn },
) =>
  [
    parsedInputStateCheck(t),
    replayPendingIndex(t),
    p
      .index(CASE_LAW_SHARED_TEXT_RULE_EPOCH_INDEX.name)
      .on(
        t.sourceId,
        storedDecisionSharedTextRuleEpoch(t.sharedTextRuleEpoch),
        t.id,
      )
      .where(sql`${t.redactedAt} IS NULL`),
  ] as const;
const parsedSourcePendingIndex = (t: ParsedSourceSchemaColumns) =>
  p
    .index("case_law_decisions_parse_pending_idx")
    .on(t.id)
    .where(sql`${t.parsedSourceRawS3Key} IS DISTINCT FROM ${t.sourceRawS3Key}`);

type PublishedCourtDateColumns = Parameters<
  typeof publishedCaseLawDecisionFor
>[0] & {
  country: PgColumn;
  court: PgColumn;
  decisionDate: PgColumn;
  id: PgColumn;
};
const publishedCourtDateIndex = (t: PublishedCourtDateColumns) =>
  p
    .index("case_law_decisions_country_court_date_published_idx")
    .on(
      t.country,
      t.court,
      sql`coalesce(${t.decisionDate}, '-infinity'::date)`,
      t.id,
    )
    .where(publishedCaseLawDecisionFor(t));

type ProvisionSearchIndexColumns = Parameters<
  typeof publishedCaseLawDecisionFor
>[0] & {
  country: PgColumn;
  citationAuthority: PgColumn;
  id: PgColumn;
};

// The id tiebreaker lets a provision page stop within an equal-authority band.
const provisionSearchIndex = (t: ProvisionSearchIndexColumns) =>
  p
    .index(CASE_LAW_PROVISION_SEARCH_INDEX.name)
    .on(t.country, sql`${t.citationAuthority} DESC`, sql`${t.id} DESC`)
    .where(publishedCaseLawDecisionFor(t));

const sitemapPublishedIndexes = (
  t: PublishedCourtDateColumns & {
    id: PgColumn;
    language: PgColumn;
    contentChangedAt: PgColumn;
    languageGroupKey: PgColumn;
    published: PgColumn;
    sourceId: PgColumn;
    updatedAt: PgColumn;
  },
) => [
  // The same month for a count on `published` that dates a decision by its
  // content; see the index's declaration.
  p
    .index(SITEMAP_CONTENT_MONTH_INDEX.name)
    .on(
      t.country,
      t.decisionDate,
      t.sourceId,
      t.contentChangedAt,
      t.id,
      t.languageGroupKey,
      t.language,
    )
    .where(sql`${t.published}`),
  // What the sitemap read before it carried the language group. Kept until the
  // promoted release no longer requires it, then retired for the one below.
  p
    .index("case_law_decisions_sitemap_shard_published_idx")
    .on(t.country, t.decisionDate, t.sourceId, t.updatedAt, t.id)
    .where(publishedCaseLawDecisionFor(t)),
  // Partial on the publication gate so the gate costs nothing per row, and
  // carrying the source (for the redistribution join), `updated_at` and `id`
  // (for the bucket), and the language group and language (for its two
  // probes) so a month is read off the index rather than the heap. Trailing
  // keys rather than INCLUDE for the reason given at
  // `case_law_decisions_citation_candidate_published_idx`.
  p
    .index(SITEMAP_MONTH_INDEX.name)
    .on(
      t.country,
      t.decisionDate,
      t.sourceId,
      t.updatedAt,
      t.id,
      t.languageGroupKey,
      t.language,
    )
    .where(publishedCaseLawDecisionFor(t)),
  // The sitemap's probes of one decision's language group, per decision of a
  // month: read off the index, the group's rows cost no heap page each.
  p
    .index(SITEMAP_LANGUAGE_GROUP_INDEX.name)
    .on(t.country, t.languageGroupKey, t.id, t.language, t.sourceId)
    .where(publishedCaseLawDecisionFor(t)),
];

const publishedCoverageIndexes = (
  t: PublishedCourtDateColumns & { sourceId: PgColumn; caseNumber: PgColumn },
) => [
  // A source without facet rows still needs exact court counts; cover its
  // published population so that fallback never needs a full-corpus scan.
  p
    .index("case_law_decisions_source_court_coverage_idx")
    .on(t.sourceId, t.court)
    .where(publishedCaseLawDecisionFor(t)),
  // Filing-year filtering must be in the index: an entire source may have
  // invalid dates, so filtering each endpoint candidate walks its full heap.
  p
    .index("case_law_decisions_source_filing_date_coverage_idx")
    .on(t.sourceId, t.decisionDate, t.id)
    .where(
      sql`${publishedCaseLawDecisionFor(t)} AND ${decisionDateNotBeforeFilingYearSql(
        {
          date: t.decisionDate,
          country: t.country,
          caseNumber: t.caseNumber,
        },
      )}`,
    ),
];

/**
 * The browse walk with one language chosen. Without it a language is a filter
 * on the country's walk, which skips every newer version in another language
 * (a multilingual court publishes most languages weeks after the first), or a
 * probe of `case_law_decisions_provision_scope_cursor_idx`, which holds no
 * date, so the page sorts every version in that language. Language sits
 * between country and the sort key, so a language's walk is its own index
 * range, read in order.
 */
const publishedLanguageDateIndex = (
  t: PublishedCourtDateColumns & { language: PgColumn },
) =>
  p
    .index("case_law_decisions_country_language_date_published_idx")
    .on(
      t.country,
      t.language,
      sql`coalesce(${t.decisionDate}, '-infinity'::date)`,
      t.id,
    )
    .where(publishedCaseLawDecisionFor(t));

/**
 * The public listing's three walks (the country, one court, one language),
 * each newest or oldest first by the same key as the published walks above,
 * but holding only the rows the listing may show. The published indexes also
 * hold a withheld source's decisions, which a walk reads and drops one by
 * one, so its reads grow with them; these hold none.
 */
/**
 * The decisions the mirror holds withheld, by source: the redistribution
 * invariant counts a settled source's disagreeing decisions on it.
 */
const sourceWithheldIndex = (t: {
  id: PgColumn;
  sourceId: PgColumn;
  sourceRedistribution: PgColumn;
}) =>
  p
    .index("case_law_decisions_source_withheld_idx")
    .on(t.sourceId, t.id)
    .where(
      sql`${t.sourceRedistribution} = ${sql.raw(`'${DECISION_SOURCE_REDISTRIBUTION.withheld}'`)}`,
    );

/**
 * The source-keyed partial indexes over decisions open to a deferred
 * document, and over withdrawn decisions.
 */
const openDocumentAndWithdrawalIndexes = (
  t: Parameters<typeof pendingDeferredDocumentSql>[0] & {
    sourceId: PgColumn;
    decisionDate: ExtraConfigColumn;
    id: PgColumn;
  },
) => [
  // Date-led drain: exclude corpus-served rows from the ordered backlog,
  // using the same outstanding predicate as every document queue read.
  p
    .index("case_law_decisions_document_open_outstanding_date_idx")
    .on(t.sourceId, t.decisionDate.desc().nullsLast(), t.id)
    .where(pendingDeferredDocumentSql(t)),
  // Presence probe for every unfilled deferred document, including rows
  // cooling down or parked. Its exact predicate excludes corpus-served
  // trimmed rows, so an empty probe ranges over this index rather than the
  // decisions table.
  p
    .index("case_law_decisions_document_open_outstanding_idx")
    .on(t.sourceId, t.id)
    .where(pendingDeferredDocumentSql(t)),
  // Withdrawn decisions, few by design: the per-source census of
  // withdrawals and their holds (`withdrawalHoldCensusQuery`) ranges over
  // this index rather than the decisions table.
  p
    .index("case_law_decisions_withdrawn_source_idx")
    .on(t.sourceId, t.id)
    .where(sql`${t.textWithdrawnAt} IS NOT NULL`),
];

const listedDateIndexes = (
  t: PublishedCourtDateColumns & {
    decisionType: PgColumn;
    language: PgColumn;
    sourceRedistribution: PgColumn;
  },
) => [
  p
    .index(CASE_LAW_LISTED_DATE_INDEXES.country)
    .on(t.country, sql`coalesce(${t.decisionDate}, '-infinity'::date)`, t.id)
    .where(listedCaseLawDecisionFor(t)),
  p
    .index(CASE_LAW_LISTED_DATE_INDEXES.court)
    .on(
      t.country,
      t.court,
      sql`coalesce(${t.decisionDate}, '-infinity'::date)`,
      t.id,
    )
    .where(listedCaseLawDecisionFor(t)),
  p
    .index(CASE_LAW_LISTED_DATE_INDEXES.language)
    .on(
      t.country,
      t.language,
      sql`coalesce(${t.decisionDate}, '-infinity'::date)`,
      t.id,
    )
    .where(listedCaseLawDecisionFor(t)),
];

/** The listing's walk for a decision type: one ordered range per folded type. */
const listedDecisionTypeDateIndex = (
  t: PublishedCourtDateColumns & {
    decisionType: PgColumn;
    sourceRedistribution: PgColumn;
  },
) =>
  p
    .index(CASE_LAW_LISTED_DECISION_TYPE_DATE_INDEX)
    .on(
      t.country,
      sql`lower(${t.decisionType})`,
      sql`coalesce(${t.decisionDate}, '-infinity'::date)`,
      t.id,
    )
    .where(listedCaseLawDecisionFor(t));

/**
 * The resolver's candidate lookup, answered entirely from the index. The key
 * alone finds the candidates; jurisdiction and date are what decide between
 * them, and the target id is what gets written. Carrying all four keeps the
 * per-citation cost to one index probe instead of a probe plus a heap fetch
 * per candidate, which on a corpus of this size is the difference between a
 * resolution pass that fits in cache and one that reads the decisions table
 * at random.
 *
 * `id` is a fourth key column rather than an INCLUDE payload only because the
 * Drizzle version in use cannot express INCLUDE; the two are the same
 * index-only scan here, since nothing ever ranges on `id` in this order.
 *
 * The resolver reads candidate holders before its caller applies a
 * publication gate, so keep the existing all-row lookup. The public identity
 * read has a separate publication-partial index.
 *
 * Every comparison of a key reads its match key (`case-number-match-key.ts`),
 * so a citation printed with a four-digit year finds the holder stored with
 * two, and the reverse. No read compares the raw key. The raw-key published
 * index stays until a release stops requiring it, since the release before
 * that one refuses to start without it; the next release then retires it.
 */
const citationCandidateIndexes = (
  t: PublishedCourtDateColumns & { citationKey: PgColumn },
) => [
  p
    .index("case_law_decisions_citation_candidate_published_idx")
    .on(t.citationKey, t.country, t.decisionDate, t.id)
    .where(
      sql`${isNotNull(t.citationKey)} AND ${publishedCaseLawDecisionFor(t)}`,
    ),
  p
    // Full, not partial: the match-key expression's statistics come only
    // from a non-partial index.
    .index("case_law_decisions_citation_match_key_all_idx")
    .on(caseNumberMatchKeySql(t.citationKey), t.country, t.decisionDate, t.id),
  p
    .index("case_law_decisions_citation_match_key_published_idx")
    .on(caseNumberMatchKeySql(t.citationKey), t.country, t.decisionDate, t.id)
    .where(
      sql`${isNotNull(t.citationKey)} AND ${publishedCaseLawDecisionFor(t)}`,
    ),
];

/**
 * A source's decisions in the order their content changed. A row unchanged
 * since the column was added holds NULL and is never read through it, so the
 * index starts small.
 */
const sourceContentChangedIndex = (t: {
  sourceId: PgColumn;
  contentChangedAt: PgColumn;
  id: PgColumn;
}) =>
  p
    .index("case_law_decisions_source_content_changed_idx")
    .on(t.sourceId, t.contentChangedAt, t.id)
    .where(isNotNull(t.contentChangedAt));

const partCanaryIndexes = (t: {
  sourceId: PgColumn;
  createdAt: PgColumn;
  id: PgColumn;
  sourceRawPartPresence: SQLWrapper;
  fulltext: SQLWrapper;
  redactedAt: SQLWrapper;
}) => [
  p
    .index("case_law_decisions_notice_canary_idx")
    .on(t.sourceId, t.createdAt, t.id)
    .where(sql`${t.sourceRawPartPresence} ->> 'notice' = 'present'`),
  p
    .index("case_law_decisions_formex_canary_idx")
    .on(t.sourceId, t.createdAt, t.id)
    .where(sql`${t.sourceRawPartPresence} ->> 'formex' = 'present'`),
  p
    .index("case_law_decisions_unknown_canary_idx")
    .on(t.sourceId, t.createdAt, t.id)
    .where(
      sql`${isNull(t.sourceRawPartPresence)} AND ${isNotNull(t.fulltext)} AND ${isNull(t.redactedAt)}`,
    ),
];

export const caseLawDecisions = p.pgTable(
  "case_law_decisions",
  {
    id: pUuid<"caseLawDecision">().primaryKey(),
    sourceId: safeUuid<"caseLawSource">("source_id")
      .notNull()
      .references(() => caseLawSources.id, { onDelete: "cascade" }),
    /** The decision's primary citable reference; `caseNumberType` says what kind. */
    caseNumber: p.varchar("case_number", { length: 256 }).notNull(),
    /**
     * Whether `caseNumber` is a docket, an authority's reference number, or a
     * reporter or neutral citation. The
     * identifier rows are an unordered set, so they cannot say which of them
     * is the primary; this column does.
     */
    caseNumberType: p
      .varchar("case_number_type", {
        length: 32,
        enum: DECISION_PRIMARY_REFERENCE_TYPES,
      })
      .default(DECISION_IDENTIFIER_TYPES.CASE_NUMBER)
      .notNull(),
    /**
     * The jurisdiction's key for `caseNumber`. A citation's text canonicalizes
     * to the same key, so resolution is an indexed equality join rather than
     * a scan. Null when the case number does not canonicalize, which keeps
     * unresolvable rows out of the join instead of matching on "", and when
     * it is not a docket: citations reach such a decision through its typed
     * identifiers.
     */
    citationKey: p.varchar("citation_key", { length: 128 }),
    /**
     * The case file `caseNumber` belongs to, keyed by its jurisdiction's
     * docket grammar with any sheet or part the publisher printed after it
     * cut away (`docketFamilyKeyOf`), so every decision of one file shares it
     * however its own docket is spelled. Null when the docket does not parse,
     * when the jurisdiction has no docket grammar, when the reference is not
     * a docket, and on rows no write has keyed yet.
     */
    docketFamilyKey: p.text("docket_family_key"),
    slug: p.varchar({ length: 256 }),
    ecli: p.varchar({ length: 256 }),
    court: p.varchar({ length: 512 }).notNull(),
    /**
     * The court directory's id for `court`, in a jurisdiction that identifies
     * courts by directory id (`decision-court-identity.ts`): stated by the
     * source in a directory jurisdiction, read off the printed court name in
     * a printed-name one (CZE, SVK), where rows stored before that carry none
     * until repaired. Null everywhere else. `court` is then the directory's
     * canonical name for it, and the name the publisher printed stays in
     * `metadata.court`.
     */
    courtId: p.varchar("court_id", { length: DECISION_COURT_ID_MAX_LENGTH }),
    // A migration-owned trigger validates inserts and actual country changes,
    // while permitting unrelated updates that repair legacy malformed rows.
    country: p.varchar({ length: 3 }).notNull(),
    language: p.varchar({ length: 8 }).notNull(),
    languageGroupKey: p.varchar("language_group_key", {
      length: 512,
    }),
    decisionDate: p.date("decision_date"),
    decisionType: p.varchar("decision_type", { length: 128 }),
    /** Extraction defects in the stored document, independent of parser and jurisdiction. */
    extractionWarnings: jsonb("extraction_warnings")
      .$type<ExtractionWarnings>()
      .notNull()
      .default([]),
    fulltext: p.text(),
    /** Last reconciliation attempt to re-read a textless listing-only detail. */
    textlessDetailRecheckedAt: timestamptz("textless_detail_rechecked_at"),
    sections: jsonb().$type<DecisionSection[]>(),
    documentAst: jsonb("document_ast").$type<DocumentAst | EmptyAst>(),
    /**
     * AI-generated structural analysis: hierarchical headings
     * with annotations anchored to paragraph ranges. Generated
     * on-demand on first open, persisted permanently.
     * null = not yet generated.
     */
    analysis: jsonb().$type<PersistedDecisionAnalysis>(),
    /**
     * Parser version that produced documentAst. Compared
     * against the adapter's current version on read; stale
     * ASTs are re-parsed lazily from sourceRaw in S3.
     */
    parserVersion: p.smallint("parser_version").default(0),
    /** Null denotes the baseline and keeps unstamped rows compact. */
    sharedTextRuleEpoch: p.integer("shared_text_rule_epoch"),
    sharedTextRuleVersions: jsonb(
      "shared_text_rule_versions",
    ).$type<SharedTextRuleVersionVector>(),
    /** Missing coverage is never proof that a rule could not change output. */
    sharedTextRuleEvidence: jsonb(
      "shared_text_rule_evidence",
    ).$type<SharedTextRuleEvidenceVector>(),
    /** Version of the header/holding appeal extraction last completed; null means unexamined. */
    reviewExtractionVersion: p.smallint("review_extraction_version"),
    /**
     * Version of the derivation the stored outgoing citations came from,
     * stamped by the write that rewrote them; null means none recorded.
     */
    citationExtractionVersion: p.smallint("citation_extraction_version"),
    /**
     * Raw source HTML/JSON from the court website, stored
     * verbatim for future re-parsing without re-downloading.
     * Compressed at the application level if needed.
     */
    sourceRaw: p.text("source_raw"),
    sourceRawS3Key: p.varchar("source_raw_s3_key", {
      length: 512,
    }),
    sourceRawContentType: p.varchar("source_raw_content_type", { length: 128 }),
    /** Presence of the retained source parts. Null means the artifact has not been examined. */
    sourceRawPartPresence: jsonb(
      "source_raw_part_presence",
    ).$type<SourceRawPartPresence>(),
    sourceUrl: p.varchar("source_url", { length: 2048 }),
    documentUrl: p.varchar("document_url", { length: 2048 }),
    /**
     * The publisher's own identifier for this document, as the source states
     * it. This is what identifies a decision.
     *
     * A case number cannot: courts number their dockets per court, so one
     * source covering many courts issues the same number many times over
     * (`0T/42/2019` exists at most Slovak district courts). Keying on it
     * makes two unrelated decisions the same row. The publisher's id is
     * unique across the whole source by construction.
     *
     * Null for sources without a publisher document id; their fallback
     * identity uses court-qualified evidence or normalized content.
     */
    sourceDocumentId: p.varchar("source_document_id", { length: 256 }),
    /** Canonical court and decision evidence for rows without a publisher document id. */
    fallbackIdentityKey: p.varchar("fallback_identity_key", { length: 320 }),
    /** Weak source cohort; individual members are identified by normalized content. */
    fallbackCohortKey: p.varchar("fallback_cohort_key", { length: 320 }),
    /** Nonunique court/docket publication scope; compatible stated fields disambiguate enrichment. */
    fallbackPublicationHash: p.varchar("fallback_publication_hash", {
      length: 64,
    }),
    fallbackContentHash: p.varchar("fallback_content_hash", { length: 64 }),
    /** Canonical document proof shared by weak and strong observations, independent of corpus mode. */
    fallbackDocumentHash: p.varchar("fallback_document_hash", { length: 64 }),
    /**
     * Sheet number within the court file (číslo listu), where the source
     * appends one to the docket: `11 C 153/2025-28` is sheet 28 of case
     * `11 C 153/2025`.
     *
     * It is not part of the case reference and no one cites it, so it is kept
     * out of `caseNumber`, which would otherwise fragment one case into a row
     * per sheet and match no citation. Null wherever the source appends
     * nothing.
     */
    sheetNumber: p.varchar("sheet_number", { length: 32 }),
    /**
     * Bookkeeping for sources that ingest metadata first and fetch the
     * document later (see `ingestion/sk-document-backfill.ts`).
     * `documentFetchRequestedAt` is the first read that asked for the
     * document and orders the queue's priority tier; it is set once, so
     * repeat readers do not push a decision back. `documentFetchAttempts`
     * counts fetch attempts, so a document that keeps failing stops
     * holding the front of the queue.
     * `documentFetchAttemptedAt` is when the current attempt started: it
     * is the durable claim that keeps two scheduler runs from downloading
     * the same document at once, and it expires so a worker that died
     * mid-fetch does not strand the row.
     */
    documentFetchRequestedAt: timestamptz("document_fetch_requested_at"),
    documentFetchAttemptedAt: timestamptz("document_fetch_attempted_at"),
    documentFetchAttempts: p
      .integer("document_fetch_attempts")
      .default(0)
      .notNull(),
    metadata: jsonb().$type<Record<string, unknown>>().default({}),
    sourceHash: p.varchar("source_hash", { length: 64 }),
    /** Algorithm version under which `sourceHash` was computed. */
    sourceHashVersion: p.smallint("source_hash_version").default(0).notNull(),
    /** Input fingerprint retained with the parse, not a guess for legacy output. */
    parsedSourceHash: p.varchar("parsed_source_hash", { length: 64 }),
    parsedSourceHashVersion: p.smallint("parsed_source_hash_version"),
    /** Immutable raw object actually used for the stored parse. */
    parsedSourceRawS3Key: p.varchar("parsed_source_raw_s3_key", {
      length: 512,
    }),
    /**
     * Whether the stored parse was made from the decision's current input:
     * derived from the columns above by a database trigger on every write,
     * NULL only for rows written before it existed and not yet derived.
     */
    parsedInputState: p.text("parsed_input_state", {
      enum: PARSED_INPUT_STATES,
    }),
    /**
     * Whether the decision is a listing-only observation: derived from the
     * metadata marker (`case_law_listing_only()`) by the trigger
     * `case_law_decisions_zz_listing_only` on every insert and every write
     * that names metadata or this column; a value a writer sets is replaced.
     * NULL only for rows written before it existed and not yet derived by
     * the backfill. Unindexed, so deriving it keeps an update HOT.
     */
    listingOnly: p.boolean("listing_only"),
    sourceObservedAt: timestamptz("source_observed_at"),
    sourceObservationOrder: p.bigint("source_observation_order", {
      mode: "bigint",
    }),
    sourceObservationHash: p.varchar("source_observation_hash", { length: 64 }),
    redactedAt: timestamptz("redacted_at"),
    /**
     * When the decision's document was taken back (`withdraw-document.ts`):
     * the identity stays published, its text and everything derived from it
     * does not. The withdrawal writes it before it touches any stored copy,
     * so a withdrawal that stops halfway is already in force, and nothing
     * that compacts storage removes it. Only ingestion writing a new
     * document from the publisher onto the row clears it. Readers ask
     * `lib/case-law/decision-text-availability.ts`, never this column.
     */
    textWithdrawnAt: timestamptz("text_withdrawn_at"),
    /**
     * When the decision was retired into a canonical copy. Only the decision
     * alias triggers write it: an alias naming the decision sets it, removing
     * the alias clears it, and a guard refuses any other change. A retired
     * decision is erased from every search generation.
     */
    retiredAt: timestamptz("retired_at"),
    /**
     * Whether the decision is public: not redacted, not listing-only and not
     * retired (`case_law_published()`). The trigger
     * `case_law_decisions_zz_listing_only_published` derives it on every
     * insert and every
     * write that names one of those columns, metadata or this one; a value a
     * writer sets is replaced. NULL while `listing_only` is not derived.
     */
    published: p.boolean("published"),
    /**
     * The decision's source's redistribution policy, mirrored so a public
     * walk's index can leave a withheld source's rows out. A migration-owned
     * trigger derives it on every insert and source change; when the policy
     * changes, the mirror job rewrites the source's rows in governed batches.
     * Readers still join the source's own policy for what they serve.
     */
    sourceRedistribution: p
      .varchar("source_redistribution", { length: 16 })
      .$type<DecisionSourceRedistribution>()
      .default(DECISION_SOURCE_REDISTRIBUTION.allowed)
      .notNull(),
    corpusMirrorStatus: p
      .varchar("corpus_mirror_status", {
        length: 16,
        enum: CASE_LAW_CORPUS_MIRROR_STATUSES,
      })
      .default(CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED)
      .notNull(),
    /**
     * Materialized citation-authority ranking signal: the
     * ln(1 + weighted-citation-sum) value that `citationScore()`
     * computes. Precomputed by the post-ingestion citation pass so
     * search reads it instead of recomputing the citation-graph
     * aggregate per query. Decays slowly with time; refreshed on a
     * schedule, whose position lives in `case_law_citation_authority_sweep`.
     */
    citationAuthority: p
      .doublePrecision("citation_authority")
      .default(0)
      .notNull(),
    citationCount: p.integer("citation_count").default(0).notNull(),
    /**
     * Retired: the sweep no longer stamps rows it recomputes. Kept for one
     * release so a task from the previous one can still write it.
     */
    citationAuthorityComputedAt: timestamptz("citation_authority_computed_at"),
    /**
     * Object-storage keys for the canonical corpus payloads. Populated
     * by the corpus-storage backfill / ingestion write whenever
     * CORPUS_STORAGE_MODE is not "off". Null = canonical text still lives
     * only in the `fulltext`/`sections`/`documentAst` columns
     * (pre-migration). Under CORPUS_STORAGE_MODE=canonical the inverse
     * holds: these are set and those columns are NULL.
     */
    textS3Key: p.varchar("text_s3_key", { length: 512 }),
    normalizedS3Key: p.varchar("normalized_s3_key", { length: 512 }),
    astS3Key: p.varchar("ast_s3_key", { length: 512 }),
    /** sha256 of the canonical payload; what object storage is keyed on. */
    contentHash: p.varchar("content_hash", { length: 64 }),
    /**
     * The full text's size in UTF-8 bytes, wherever the text is stored. The
     * trigger `case_law_decisions_zx_fulltext_bytes` measures it whenever
     * `fulltext` holds the text; once only object storage does, it keeps the
     * size the settling writer declared (`corpusMirrorColumns`). NULL: no
     * full text, or a size not known (rows trimmed before this column).
     * Unindexed, so writing it keeps an update HOT.
     */
    fulltextBytes: p.integer("fulltext_bytes"),
    /**
     * Markers of the retired index projection. Nothing reads or writes them;
     * they stay for one release so a task from the previous one can still
     * write them, and are dropped after that.
     */
    indexedHash: p.varchar("indexed_hash", { length: 64 }),
    indexedGeneration: p.varchar("indexed_generation", { length: 64 }),
    indexedAt: timestamptz("indexed_at"),
    /**
     * Monotonic order of the decision's projection desired-state changes. No
     * generation's desired epoch exceeds it; leases are fenced by their own
     * generation's desired state. Bookkeeping: writing it keeps `updated_at`.
     */
    projectionEpoch: p
      .bigint("projection_epoch", { mode: "bigint" })
      .default(0n)
      .notNull(),
    createdAt: timestamptz("created_at")
      .default(sql`clock_timestamp()`)
      .notNull(),
    updatedAt: timestamptz("updated_at")
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
    /**
     * When the decision's content last changed: stamped by a migration-owned
     * trigger on insert and on every write that changes a content column
     * (`case-law-content-changed-at.ts`), whatever the writer; a value a
     * writer sets is discarded. NULL means unchanged since the column was
     * added.
     */
    contentChangedAt: timestamptz("content_changed_at"),
    /** NSS reporter entry number as published. */
    nssReporterNumber: p.text("nss_reporter_number"),
    /** NSS reporter year as published. */
    nssReporterYear: p.text("nss_reporter_year"),
    /** NSS reporter issue as published. */
    nssReporterIssue: p.text("nss_reporter_issue"),
    /** NSS keyword-search taxonomy code as published. */
    nssKeywordSearchCode: p.text("nss_keyword_search_code"),
    /** Extended-chamber registry reference for the matched original. */
    nssRegistryCaseNumber: p.text("nss_registry_case_number"),
    /** Full published reference of the referring order. */
    nssRegistryReferral: p.text("nss_registry_referral"),
    /** Referral date in the publisher’s original notation. */
    nssRegistryReferralDate: p.text("nss_registry_referral_date"),
    /** Cases opposed in the extended-chamber proceeding, as published. */
    nssRegistryAgainstCases: p.text("nss_registry_against_cases"),
    /** Publisher status of the extended-chamber proceeding. */
    nssRegistryStatus: p.text("nss_registry_status"),
    /** Publisher annotation of the extended-chamber proceeding. */
    nssRegistryAnnotation: p.text("nss_registry_annotation"),
  },
  (t) => [
    parsedSourceComplete(t),
    p.check(
      "case_law_decisions_projection_epoch_nonnegative",
      sql`${t.projectionEpoch} >= 0`,
    ),
    p.check(
      "case_law_decisions_case_number_type_values",
      sql`${t.caseNumberType} IN (${sql.join(DECISION_PRIMARY_REFERENCE_TYPE_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "case_law_decisions_corpus_mirror_status_values",
      sql`${t.corpusMirrorStatus} IN (${sql.join(CASE_LAW_CORPUS_MIRROR_STATUS_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "case_law_decisions_pending_corpus_mirror_has_no_pointers",
      sql`${t.corpusMirrorStatus} = 'settled' OR (${t.textS3Key} IS NULL AND ${t.normalizedS3Key} IS NULL AND ${t.astS3Key} IS NULL AND ${t.contentHash} IS NULL)`,
    ),
    p.check(
      "case_law_decisions_redacted_payload_erased",
      sql`${t.redactedAt} IS NULL OR (${t.fulltext} IS NULL AND ${t.sections} IS NULL AND ${t.documentAst} IS NULL AND ${t.contentHash} IS NULL AND ${t.sourceRaw} IS NULL)`,
    ),
    // The bounds `canonicalDecisionDate` enforces on the write path,
    // enforced at the table as well; both derive from `DECISION_DATE_BOUNDS`,
    // whose floor is per country. A NULL date is allowed: it is how a
    // decision without a usable date is stored.
    p.check(
      CASE_LAW_DECISION_DATE_BOUNDS_CONSTRAINT,
      sql`${t.decisionDate} IS NULL OR ${decisionDateWithinBoundsSql(t.decisionDate, t.country)}`,
    ),
    // Added NOT VALID: enforced on every insert and update, so a directory
    // jurisdiction's row cannot be written or changed without its court id,
    // and a printed-name jurisdiction's row may carry one.
    p.check(
      CASE_LAW_DECISION_COURT_ID_CONSTRAINT,
      decisionCourtIdByCountrySql(t.country, t.courtId),
    ),
    // The byte budget `case_law_decisions_search_candidate_published_idx` needs its
    // variable-width columns to stay inside; `varchar(n)` bounds characters,
    // and a B-tree tuple is bounded in bytes.
    p.check(
      CASE_LAW_SEARCH_CANDIDATE_ROW_BOUND_CONSTRAINT,
      searchCandidateRowWithinBoundsSql({
        court: t.court,
        decisionType: t.decisionType,
        languageGroupKey: t.languageGroupKey,
      }),
    ),
    // Publisher ids identify documents; fallback keys include court and decision
    // evidence; weak cohort members are distinguished by published content.
    p
      .uniqueIndex("case_law_decisions_source_document_idx")
      .on(t.sourceId, t.sourceDocumentId)
      .where(isNotNull(t.sourceDocumentId)),
    ...fallbackDecisionIdentityIndexes(t),
    p
      .uniqueIndex("case_law_decisions_slug_uidx")
      .on(t.slug)
      .where(isNotNull(t.slug)),
    p.index("case_law_decisions_case_number_idx").on(t.caseNumber),
    p.index("case_law_decisions_court_idx").on(t.court),
    p.index("case_law_decisions_country_idx").on(t.country),
    p
      .index("case_law_decisions_provision_scope_cursor_idx")
      .on(t.country, t.language, t.id),
    p.index("case_law_decisions_date_idx").on(t.decisionDate),
    p.index("case_law_decisions_ecli_idx").on(t.ecli).where(isNotNull(t.ecli)),
    ecliUpperIndex(t.ecli),
    // A bare docket's lookup reads its whole case file by this key, siblings
    // stored with their sheet included.
    p
      .index("case_law_decisions_docket_family_key_idx")
      .on(t.docketFamilyKey)
      .where(isNotNull(t.docketFamilyKey)),
    // Bounded cross-publisher ruling lookup: jurisdiction and court first,
    // then the normalized docket family shared by equivalent publications.
    p
      .index("case_law_decisions_republished_ruling_idx")
      .on(t.country, t.court, t.docketFamilyKey, t.id)
      .where(isNotNull(t.docketFamilyKey)),
    // The rows absorbed into a decision, so a read of what users saved on
    // them (links, annotations, answers) finds them from the decision.
    p
      .index("case_law_decisions_absorbed_into_idx")
      .on(decisionAbsorbedIntoSql(t.metadata), t.id)
      .where(sql`${decisionAbsorbedIntoSql(t.metadata)} IS NOT NULL`),
    p
      .index("case_law_decisions_lang_group_idx")
      .on(t.languageGroupKey)
      .where(isNotNull(t.languageGroupKey)),
    p.index("case_law_decisions_created_at_idx").on(t.createdAt),
    parsedSourcePendingIndex(t),
    ...parsedInputStateTableItems(t),
    // The generation rebuild walks its snapshot in decision-date order, so the
    // documents one split receives cover a contiguous span of dates and a
    // timestamp-filtered query can skip the splits outside its window. The
    // expression, direction and tiebreaker mirror the walk's ORDER BY exactly,
    // so a page is an index range rather than a sort of the corpus. Undated
    // decisions coalesce to `-infinity`: they sort first, as one band, matching
    // the earliest-possible timestamp their documents carry.
    p
      .index("case_law_decisions_corpus_generation_date_cursor_idx")
      .on(sql`coalesce(${t.decisionDate}, '-infinity'::date)`, t.id),
    // The public browse walk scoped to one court reads the same sort key
    // newest first; led by country and court so a small court's walk is its
    // own index range instead of a skip through the corpus-wide date index.
    p
      .index("case_law_decisions_country_court_date_idx")
      .on(
        t.country,
        t.court,
        sql`coalesce(${t.decisionDate}, '-infinity'::date)`,
        t.id,
      ),
    // The vocabulary's loose scan needs no heap publication filter. Keep the
    // all-row twin for administrative country/court candidate reads.
    publishedCourtDateIndex(t),
    // The same walk with no court chosen, which is how the browse page opens.
    // Court sits between country and the sort key above, so that index orders
    // a country's rows by court first and cannot serve this walk's ORDER BY;
    // it would fall back to the corpus-wide date index and skip every other
    // country's rows. Same expression, direction and tiebreaker, led by
    // country alone.
    p
      .index("case_law_decisions_country_date_published_idx")
      .on(t.country, sql`coalesce(${t.decisionDate}, '-infinity'::date)`, t.id)
      .where(publishedCaseLawDecisionFor(t)),
    publishedLanguageDateIndex(t),
    ...listedDateIndexes(t),
    p
      .index("case_law_decisions_source_generation_cursor_idx")
      .on(t.sourceId, t.createdAt, t.id),
    ...partCanaryIndexes(t),
    p.index("case_law_decisions_source_id_page_idx").on(t.sourceId, t.id),
    sourceWithheldIndex(t),
    sourceContentChangedIndex(t),
    p
      .index("case_law_decisions_textless_detail_recheck_idx")
      .on(
        t.sourceId,
        sql`coalesce(${t.textlessDetailRecheckedAt}, ${t.updatedAt})`,
        t.id,
      )
      .where(
        sql`${t.fulltext} IS NULL
          AND ${storedObservationIsListingOnly(t.metadata)}
          AND ${t.redactedAt} IS NULL`,
      ),
    p
      .index(CASE_LAW_LIVE_LEGACY_RAW_INDEX)
      .on(t.sourceId, t.id)
      .where(
        liveCaseLawLegacyReferenceSql({
          decisionId: t.id,
          redactedAt: t.redactedAt,
          sourceId: t.sourceId,
          sourceRawS3Key: t.sourceRawS3Key,
        }),
      ),
    // The coverage page's week of one source's arrivals, answered from the
    // index alone. The cursor index above finds the same range and then
    // fetches every row in it to evaluate the publication gate, which reads
    // `metadata`: a week of one busy source is over a hundred thousand rows
    // and as many random reads. Partial on the gate, as
    // `case_law_decisions_search_candidate_published_idx` is, the count needs no heap.
    // The cursor index stays: ingestion walks listing-only rows too.
    p
      .index("case_law_decisions_source_arrivals_published_idx")
      .on(t.sourceId, t.createdAt)
      .where(publishedCaseLawDecisionFor(t)),
    // Exact coverage bounds per source use two endpoint probes.
    p
      .index("case_law_decisions_source_decision_date_coverage_idx")
      .on(t.sourceId, t.decisionDate, t.id)
      .where(publishedCaseLawDecisionFor(t)),
    ...publishedCoverageIndexes(t),
    // The sitemap shard refresh: the public countries' published decisions,
    // counted per month and bucket with their newest `updated_at`.
    ...sitemapPublishedIndexes(t),
    p
      .index("case_law_decisions_updated_id_idx")
      .on(t.updatedAt.desc(), t.id.desc()),
    // The corpus status's newest row of one country: led by country so the
    // walk stops at the first row instead of filtering past every newer row
    // of the other countries.
    p
      .index("case_law_decisions_country_updated_idx")
      .on(t.country, t.updatedAt.desc(), t.id.desc()),
    // The same status broken down by court. Two reads ride this one index:
    // the newest row of a named court, and that court's rows touched since
    // the "added recently" window opened. `created_at` is a trailing key so
    // the counts are answered without a heap fetch; it is never ranged on.
    p
      .index("case_law_decisions_country_court_updated_idx")
      .on(t.country, t.court, t.updatedAt.desc(), t.createdAt),
    // The same two reads under the publication gate, which every public read
    // carries: the gate reads `metadata`, so on the index above every row in
    // the window is fetched to test it and a court with a busy week overruns
    // the read's budget. Partial on the gate, the counts are index-only again.
    p
      .index("case_law_decisions_court_activity_idx")
      .on(t.country, t.court, t.updatedAt.desc(), t.createdAt)
      .where(storedObservationHasDetail(t.metadata)),
    p
      .index("case_law_decisions_citation_authority_idx")
      .on(t.citationAuthority),
    provisionSearchIndex(t),
    ...citationCandidateIndexes(t),
    // The search's candidate read, answered entirely from the index. A page of
    // ten is blended from a few hundred candidates the engine proposed, and
    // each one was a random fetch into a heap far too large to cache: the ids
    // arrive in engine-rank order, so the fetches are scattered and a cold
    // request paid for every one of them.
    //
    // `id` is the lookup. Everything the request applies or reads rides along
    // as a trailing key: the filters it may add (`country` always, the rest
    // when the reader narrows) and the five columns the blend reads. Trailing
    // keys rather than an INCLUDE payload for the same reason as
    // `case_law_decisions_citation_candidate_published_idx`.
    //
    // Partial on the publication gate because that gate reads `metadata`, a
    // JSONB blob no index can carry: as a predicate it costs nothing per row
    // and drops the listing-only rows the read discards anyway. The predicate
    // is built from `publishedCaseLawDecisionFor`, the same function the reads
    // apply, so the two texts cannot drift apart and leave the index unusable.
    //
    // The three variable-width columns it carries are bounded by
    // `case_law_decisions_search_candidate_row_bound` below, so no row can
    // build a tuple this index cannot hold.
    p
      .index("case_law_decisions_search_candidate_published_idx")
      .on(
        t.id,
        t.country,
        t.sourceId,
        t.court,
        t.decisionDate,
        t.decisionType,
        t.language,
        t.citationAuthority,
        t.languageGroupKey,
      )
      .where(publishedCaseLawDecisionFor(t)),
    // Deferred-document queue, priority tier: decisions a reader asked
    // for, oldest request first. Partial on the pending predicate, so
    // the index stays proportional to the queue, not to the corpus.
    p
      .index("case_law_decisions_document_demand_idx")
      .on(t.documentFetchRequestedAt, t.id)
      .where(
        sql`${t.fulltext} is null and ${t.documentUrl} is not null and ${t.documentFetchRequestedAt} is not null`,
      ),
    ...openDocumentAndWithdrawalIndexes(t),
    // Deferred-document queue, parked decisions: the pending rows that used
    // up their attempts. The pending index above holds every decision whose
    // text lives outside `fulltext`, so counting or requeueing parked rows
    // through it walks most of the source to find a few. This one holds
    // only rows that ever reached the threshold, keyed (source, id) for the
    // count and the requeue's id-ordered batch. The attempt test is
    // `documentFetchParked`, the same text the parked reads apply, so the
    // two cannot drift and leave the index unmatched; the rest of the
    // pending predicate stays a heap filter.
    //
    // Cost: an attempt-count change can no longer be a HOT update, so each
    // claim of a document writes an entry to every index on the table.
    // Accepted because the walk's rate is modest and a successful fill
    // already rewrites indexed columns of the same row.
    p
      .index("case_law_decisions_document_parked_idx")
      .on(t.sourceId, t.id)
      .where(
        sql`${t.fulltext} is null and ${t.documentUrl} is not null and ${documentFetchParked(t.documentFetchAttempts)}`,
      ),
    // Same rule as on the citation side: null means "does not canonicalize",
    // and an empty string would make every such decision a candidate for
    // every such citation.
    p.check("decisions_citation_key_non_empty", sql`${t.citationKey} <> ''`),
    p.check(
      "case_law_decisions_source_redistribution_values",
      sql`${t.sourceRedistribution} IN (${sql.join(
        Object.values(DECISION_SOURCE_REDISTRIBUTION).map((value) =>
          sql.raw(`'${value}'`),
        ),
        sql`, `,
      )})`,
    ),
    ...globalCaseLawPolicies(),
    // Neither reader role holds a policy here: both read decisions through
    // the published and unredacted views, which own their row filters.
    ...caseLawAnalysisWriterPolicies(),
    ...caseLawAnalysisReaderDecisionPolicies(),
    ...corpusSampleReaderDecisionPolicies(),
    listedDecisionTypeDateIndex(t),
  ],
);

// Keep ingestion-only state out of the decision read views.
const {
  sourceRawPartPresence: _partPresence,
  sharedTextRuleEpoch: _sharedTextRuleEpoch,
  sharedTextRuleVersions: _sharedTextRuleVersions,
  sharedTextRuleEvidence: _sharedTextRuleEvidence,
  citationExtractionVersion: _citationExtractionVersion,
  // Not read through the views until every row is derived; the views then
  // move their predicate onto it in the same migration that recreates them.
  listingOnly: _listingOnly,
  // Publication reads move to a typed published flag that includes it.
  retiredAt: _retiredAt,
  // That flag: the views select only published rows, so it is not a read
  // column; their predicate moves onto it once every row is derived.
  published: _published,
  ...caseLawDecisionReadColumns
} = getColumns(caseLawDecisions);

/** Published decisions, with columns and types derived from the base table. */
export const publishedCaseLawDecisions = p
  .pgView("case_law_published_decisions")
  .as((qb) =>
    qb
      .select(caseLawDecisionReadColumns)
      .from(caseLawDecisions)
      .where(publishedCaseLawDecisionFor(caseLawDecisions)),
  );

/** Unredacted decisions for the public subject's narrowly scoped locator. */
export const unredactedCaseLawDecisions = p
  .pgView("case_law_unredacted_decisions")
  .as((qb) =>
    qb
      .select(caseLawDecisionReadColumns)
      .from(caseLawDecisions)
      .where(unredactedCaseLawDecisionFor(caseLawDecisions)),
  );

/** Searchable identifiers stated by a decision's publisher. */
export const caseLawDecisionIdentifiers = p.pgTable(
  "case_law_decision_identifiers",
  {
    decisionId: safeUuid<"caseLawDecision">("decision_id").notNull(),
    type: p.varchar({ length: 32 }).$type<DecisionIdentifierType>().notNull(),
    value: p.varchar({ length: DECISION_IDENTIFIER_MAX_LENGTH }).notNull(),
    normalizedValue: p
      .varchar("normalized_value", {
        length: DECISION_IDENTIFIER_MAX_LENGTH,
      })
      .notNull(),
    /**
     * When the identifier was declared an alias of the decision (the spelling
     * of a record retired into it) rather than derived from its observation.
     * A refresh re-derives observed identifiers and keeps declared ones.
     */
    declaredAt: timestamptz("declared_at"),
    /** Ingestion-only independent support; attachment claims live on their publisher posts. */
    independentClaims: p
      .varchar("independent_claims", { length: 32 })
      .array()
      .$type<DecisionIdentifierClaim>()
      .notNull()
      .default([DECISION_IDENTIFIER_CLAIM.UNVERIFIED]),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
  },
  (t) => [
    p.primaryKey({
      columns: [t.decisionId, t.type, t.normalizedValue],
      name: "case_law_decision_identifiers_pk",
    }),
    p
      .foreignKey({
        columns: [t.decisionId],
        foreignColumns: [caseLawDecisions.id],
        name: "case_law_decision_identifiers_decision_id_fk",
      })
      .onDelete("cascade"),
    p
      .index("case_law_decision_identifiers_lookup_idx")
      .on(t.type, t.normalizedValue, t.decisionId),
    // Every lookup and join by an identifier's value compares match keys
    // (`case-number-match-key.ts`), whichever year form each side printed.
    p
      .index("case_law_decision_identifiers_match_key_idx")
      .on(t.type, caseNumberMatchKeySql(t.normalizedValue), t.decisionId),
    p.check(
      "case_law_decision_identifiers_type_values",
      sql`${t.type} IN (${sql.join(DECISION_IDENTIFIER_TYPE_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "case_law_decision_identifiers_independent_claims",
      sql`${t.independentClaims} <@ ARRAY[${sql.join(
        DECISION_IDENTIFIER_CLAIMS.map((value) => sql`${value}`),
        sql`, `,
      )}]::varchar[] AND cardinality(${t.independentClaims}) <= ${DECISION_IDENTIFIER_CLAIMS.length}`,
    ),
    p.check(
      "case_law_decision_identifiers_value_non_empty",
      sql`${t.value} <> '' AND ${t.normalizedValue} <> ''`,
    ),
    ...globalCaseLawPolicies(),
    ...publicLawReaderPolicies(),
  ],
);

/**
 * Judges of a court, as that court publishes them.
 *
 * Public corpus data, like the decisions they sign: no workspace column, and
 * the same reader roles. A judge is identified by `(country, court, name_key)`
 * — the printed name reduced to a match key — because the publishers state a
 * name and nothing else stable.
 */
export const caseLawJudges = p.pgTable(
  "case_law_judges",
  {
    id: pUuid<"caseLawJudge">().primaryKey(),
    country: p.varchar({ length: 3 }).notNull(),
    court: p.varchar({ length: 512 }).notNull(),
    fullName: p.varchar("full_name", { length: 256 }).notNull(),
    nameKey: p.varchar("name_key", { length: 256 }).notNull(),
    termStart: p.date("term_start"),
    termEnd: p.date("term_end"),
    externalRefs: jsonb("external_refs")
      .$type<JudgeExternalRefs>()
      .default({})
      .notNull(),
    portraitS3Key: p.varchar("portrait_s3_key", { length: 512 }),
    portraitSource: p.text("portrait_source", { enum: PORTRAIT_SOURCES }),
    portraitAttribution: p.varchar("portrait_attribution", { length: 512 }),
    portraitContentType: p.varchar("portrait_content_type", { length: 64 }),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
    updatedAt: timestamptz("updated_at").defaultNow().notNull(),
  },
  (t) => [
    p
      .uniqueIndex("case_law_judges_identity_idx")
      .on(t.country, t.court, t.nameKey),
    p.check("case_law_judges_name_non_empty", sql`${t.fullName} <> ''`),
    p.check("case_law_judges_name_key_non_empty", sql`${t.nameKey} <> ''`),
    // The four portrait columns are one fact. A key with no attribution
    // would be served with nothing to credit it to, and an attribution with
    // no key credits an image that does not exist.
    p.check(
      "case_law_judges_portrait_group",
      sql`(${t.portraitS3Key} IS NULL) = (${t.portraitSource} IS NULL)
        AND (${t.portraitS3Key} IS NULL) = (${t.portraitAttribution} IS NULL)
        AND (${t.portraitS3Key} IS NULL) = (${t.portraitContentType} IS NULL)`,
    ),
    p.check(
      "case_law_judges_portrait_source_values",
      sql`${t.portraitSource} IS NULL OR ${t.portraitSource} IN (${sql.join(PORTRAIT_SOURCE_SQL_VALUES, sql.raw(","))})`,
    ),
    // The stored type is what the portrait route answers with, so the column
    // is the boundary that keeps that header an image type.
    p.check(
      "case_law_judges_portrait_content_type_shape",
      sql`${t.portraitContentType} IS NULL OR ${t.portraitContentType} LIKE 'image/%'`,
    ),
    ...globalCaseLawPolicies(),
    ...publicLawReaderPolicies(),
  ],
);

/**
 * The judges a decision names, in the roles its publisher states.
 *
 * `name_as_printed` is stored whatever the roster holds: the decision states
 * it, so it is a fact about the decision. `judge_id` is the match, and a null
 * one is an unmatched name the roster does not have yet — `name_key` is what
 * links it once the roster does.
 */
export const caseLawDecisionJudges = p.pgTable(
  "case_law_decision_judges",
  {
    decisionId: safeUuid<"caseLawDecision">("decision_id").notNull(),
    judgeId: safeUuid<"caseLawJudge">("judge_id"),
    nameAsPrinted: p.varchar("name_as_printed", { length: 256 }).notNull(),
    nameKey: p.varchar("name_key", { length: 256 }).notNull(),
    role: p.text({ enum: DECISION_JUDGE_ROLES }).notNull(),
    position: p.smallint().notNull(),
  },
  (t) => [
    p.primaryKey({
      columns: [t.decisionId, t.role, t.nameKey],
      name: "case_law_decision_judges_pk",
    }),
    p
      .foreignKey({
        columns: [t.decisionId],
        foreignColumns: [caseLawDecisions.id],
        name: "case_law_decision_judges_decision_id_fk",
      })
      .onDelete("cascade"),
    // A judge row is a roster entry, not the decision's own statement: losing
    // it leaves the printed name and the key behind for the next import to
    // match, rather than deleting the decision's judges with it.
    p
      .foreignKey({
        columns: [t.judgeId],
        foreignColumns: [caseLawJudges.id],
        name: "case_law_decision_judges_judge_id_fk",
      })
      .onDelete("set null"),
    p.index("case_law_decision_judges_judge_idx").on(t.judgeId),
    p
      .index("case_law_decision_judges_unmatched_idx")
      .on(t.nameKey)
      .where(isNull(t.judgeId)),
    p.check(
      "case_law_decision_judges_role_values",
      sql`${t.role} IN (${sql.join(DECISION_JUDGE_ROLE_SQL_VALUES, sql.raw(","))})`,
    ),
    p.check(
      "case_law_decision_judges_name_non_empty",
      sql`${t.nameAsPrinted} <> '' AND ${t.nameKey} <> ''`,
    ),
    p.check(
      "case_law_decision_judges_position_non_negative",
      sql`${t.position} >= 0`,
    ),
    ...globalCaseLawPolicies(),
    ...publicLawReaderPolicies(),
  ],
);

export const CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASES = [
  "decisions",
  "citations",
  "verify-decisions",
  "verify-citations",
  "complete",
] as const;

export type CaseLawDecisionIdentifierBackfillPhase =
  (typeof CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASES)[number];

export const CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE = {
  DECISIONS: CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASES[0],
  CITATIONS: CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASES[1],
  VERIFY_DECISIONS: CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASES[2],
  VERIFY_CITATIONS: CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASES[3],
  COMPLETE: CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASES[4],
} as const satisfies ConstantMap<CaseLawDecisionIdentifierBackfillPhase>;

/**
 * Durable progress and completion receipt for the typed-identifier rollout.
 *
 * One versioned row owns one restartable phase walk. The maintenance lane keeps
 * operator runs from overlapping; the row lock keeps page writes and cursor
 * advancement atomic. A completed row is only written after the verifier
 * observes no legacy decisions or citations, so it is evidence for removing
 * the resolver's temporary docket bridge rather than merely evidence that a
 * process reached the end of its input once.
 */
export const caseLawDecisionIdentifierBackfills = p.pgTable(
  "case_law_decision_identifier_backfills",
  {
    version: p.varchar({ length: 32 }).primaryKey(),
    phase: p
      .text({ enum: CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASES })
      .notNull()
      .default(CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.DECISIONS),
    cursorId: p.uuid("cursor_id"),
    citationCursorDecisionId: p.uuid("citation_cursor_decision_id"),
    decisionsScanned: p
      .bigint("decisions_scanned", { mode: "number" })
      .notNull()
      .default(0),
    citationsScanned: p
      .bigint("citations_scanned", { mode: "number" })
      .notNull()
      .default(0),
    firstTypedCitationCount: p
      .bigint("first_typed_citation_count", { mode: "number" })
      .notNull()
      .default(0),
    lastCompletedFirstTypedCitationCount: p
      .bigint("last_completed_first_typed_citation_count", { mode: "number" })
      .notNull()
      .default(0),
    completedAt: timestamptz("completed_at"),
    repairedCount: p.integer("repaired_count").notNull().default(0),
    lastCompletedRepairedCount: p
      .integer("last_completed_repaired_count")
      .notNull()
      .default(0),
    lastCompletedAt: timestamptz("last_completed_at"),
    verificationRetryCount: p
      .integer("verification_retry_count")
      .notNull()
      .default(0),
    verificationRetryAfter: timestamptz("verification_retry_after"),
    updatedAt: timestamptz("updated_at")
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    p.check(
      "case_law_decision_identifier_backfills_phase_values",
      sql`${t.phase} IN (${sql.join(
        CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASES.map((phase) =>
          sql.raw(`'${phase}'`),
        ),
        sql.raw(","),
      )})`,
    ),
    p.check(
      "case_law_decision_identifier_backfills_counts_nonnegative",
      sql`${t.decisionsScanned} >= 0 AND ${t.citationsScanned} >= 0`,
    ),
    p.check(
      "case_law_identifier_retry_shape",
      sql`${t.verificationRetryCount} BETWEEN 0 AND 3 AND (${t.verificationRetryCount} = 3) = (${t.verificationRetryAfter} IS NOT NULL)`,
    ),
    p.check(
      "case_law_decision_identifier_backfills_terminal_shape",
      sql`(${t.phase} = ${CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.COMPLETE}) = (${t.completedAt} IS NOT NULL)`,
    ),
    p.check(
      "case_law_decision_identifier_backfills_terminal_cursor",
      sql`${t.phase} <> ${CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.COMPLETE} OR ${t.cursorId} IS NULL`,
    ),
    ...globalCaseLawPolicies(),
  ],
);

/**
 * Durable ownership for every exact publisher identity observed for a
 * decision. `decisionId` intentionally has no foreign key: identity is
 * reserved before the decision row is inserted, so overlapping canonical and
 * fallback observations converge on the same UUID instead of racing two
 * uniqueness keys. A later retry completes any reservation whose worker died.
 */
export const caseLawDecisionSourceIdentities = p.pgTable(
  "case_law_decision_source_identities",
  {
    sourceId: safeUuid<"caseLawSource">("source_id")
      .notNull()
      .references(() => caseLawSources.id, { onDelete: "cascade" }),
    sourceDocumentId: p
      .varchar("source_document_id", { length: 256 })
      .notNull(),
    decisionId: safeUuid<"caseLawDecision">("decision_id").notNull(),
    /** Raw payload for this publisher observation, including republished copies. */
    sourceRawS3Key: p.varchar("source_raw_s3_key", { length: 512 }),
    sourceRawContentType: p.varchar("source_raw_content_type", { length: 128 }),
    sourceUrl: p.varchar("source_url", { length: 2048 }),
    sourceObservedAt: timestamptz("source_observed_at"),
    /** The source's observation order of the provenance above; only a later order replaces it. */
    sourceObservationOrder: p.bigint("source_observation_order", {
      mode: "bigint",
    }),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
  },
  (t) => [
    p.primaryKey({
      columns: [t.sourceId, t.sourceDocumentId],
      name: "case_law_decision_source_identities_pk",
    }),
    p
      .index("case_law_decision_source_identities_decision_idx")
      .on(t.decisionId),
    ...caseLawIngestionOnlyPolicies(),
  ],
);

/** Exact court-qualified fallback keys survive enrichment and retired decision UUIDs. */
export const caseLawDecisionFallbackIdentities = p.pgTable(
  "case_law_decision_fallback_identities",
  {
    sourceId: safeUuid<"caseLawSource">("source_id").notNull(),
    identityKey: p.varchar("identity_key", { length: 320 }).notNull(),
    // Canonical aliases resolve retired UUIDs, as for publisher identity reservations.
    decisionId: safeUuid<"caseLawDecision">("decision_id").notNull(),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
  },
  (t) => [
    p.primaryKey({
      columns: [t.sourceId, t.identityKey],
      name: "case_law_decision_fallback_identities_pk",
    }),
    p
      .foreignKey({
        name: "case_law_decision_fallback_identities_source_fk",
        columns: [t.sourceId],
        foreignColumns: [caseLawSources.id],
      })
      .onDelete("cascade"),
    p
      .index("case_law_decision_fallback_identities_decision_idx")
      .on(t.decisionId),
    p.check(
      "case_law_decision_fallback_identities_strong_key",
      sql`left(${t.identityKey}, length('case-number:v2:["decision",')) = 'case-number:v2:["decision",'`,
    ),
    ...caseLawIngestionOnlyPolicies(),
  ],
);

/**
 * Which kind of pair an alias joins: the same ruling from two publishers, a
 * collection's post folded into the decision that holds it as a part, or one
 * ruling a single source publishes as two documents. Each kind is applied and
 * reversed only as itself.
 */
export const CASE_LAW_DECISION_ALIAS_PAIR_KIND = {
  republished: "republished",
  collectionPart: "collection-part",
  sourceTwin: "source-twin",
} as const;

export const CASE_LAW_DECISION_ALIAS_PAIR_KINDS = [
  CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
  CASE_LAW_DECISION_ALIAS_PAIR_KIND.collectionPart,
  CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin,
] as const satisfies readonly (typeof CASE_LAW_DECISION_ALIAS_PAIR_KIND)[keyof typeof CASE_LAW_DECISION_ALIAS_PAIR_KIND][];

export type CaseLawDecisionAliasPairKind =
  (typeof CASE_LAW_DECISION_ALIAS_PAIR_KINDS)[number];

/** Retired UUIDs outlive their rows; targets remain live and chains are flattened. */
export const caseLawDecisionAliases = p.pgTable(
  "case_law_decision_aliases",
  {
    retiredDecisionId: safeUuid<"caseLawDecision">(
      "retired_decision_id",
    ).primaryKey(),
    canonicalDecisionId: safeUuid<"caseLawDecision">(
      "canonical_decision_id",
    ).notNull(),
    pairKind: p
      .text("pair_kind", { enum: CASE_LAW_DECISION_ALIAS_PAIR_KINDS })
      .notNull(),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
  },
  (t) => [
    p.check(
      "case_law_decision_aliases_pair_kind_check",
      sql`${t.pairKind} IN (${sql.raw(
        CASE_LAW_DECISION_ALIAS_PAIR_KINDS.map((kind) => `'${kind}'`).join(
          ", ",
        ),
      )})`,
    ),
    p
      .index("case_law_decision_aliases_canonical_idx")
      .on(t.canonicalDecisionId),
    p
      .foreignKey({
        name: "case_law_decision_aliases_canonical_fk",
        columns: [t.canonicalDecisionId],
        foreignColumns: [caseLawDecisions.id],
      })
      .onDelete("restrict"),
    p.check(
      "case_law_decision_aliases_not_self",
      sql`${t.retiredDecisionId} <> ${t.canonicalDecisionId}`,
    ),
    ...caseLawIngestionOnlyPolicies(),
    // A public read of a retired decision follows its alias.
    ...publicLawReaderPolicies(),
    // case_law_decision_reject_retired_uuid reads aliases during owner decision INSERT/UPDATE.
    p.pgPolicy("case_law_decision_aliases_owner", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_decision_aliases'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_decision_aliases'::regclass)`,
    }),
  ],
);

/**
 * Where a decision's block anchors went when a write replaced its document.
 * One row per anchor the stored document no longer holds: the anchor now
 * holding its text, or none when nothing does. Chains are flattened on write,
 * so a lookup is one hop. Written in the decision write's transaction.
 */
export const caseLawDecisionAnchorRedirects = p.pgTable(
  "case_law_decision_anchor_redirects",
  {
    decisionId: safeUuid<"caseLawDecision">("decision_id").notNull(),
    /** An anchor an earlier version of the decision's document held. */
    fromAnchor: p.text("from_anchor").notNull(),
    /** The current anchor holding its text; null when nothing does. */
    toAnchor: p.text("to_anchor"),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
  },
  (t) => [
    p.primaryKey({
      columns: [t.decisionId, t.fromAnchor],
      name: "case_law_decision_anchor_redirects_pk",
    }),
    p
      .foreignKey({
        columns: [t.decisionId],
        foreignColumns: [caseLawDecisions.id],
        name: "case_law_decision_anchor_redirects_decision_id_fk",
      })
      .onDelete("cascade"),
    p.check(
      "case_law_decision_anchor_redirects_anchors_shape",
      sql`${t.fromAnchor} <> '' AND (${t.toAnchor} IS NULL OR (${t.toAnchor} <> '' AND ${t.toAnchor} <> ${t.fromAnchor}))`,
    ),
    ...globalCaseLawPolicies(),
    ...publicLawReaderPolicies(),
  ],
);

/**
 * The slugs a decision held before its current one. An old link resolves
 * through its row to the decision, never to another slug. The
 * `case_law_decision_retire_slug` triggers on `case_law_decisions` write it
 * when a slug changes and refuse another decision's retired slug; a decision
 * taking its own back deletes the row.
 */
export const caseLawDecisionRetiredSlugs = p.pgTable(
  "case_law_decision_retired_slugs",
  {
    slug: p.varchar({ length: 256 }).primaryKey(),
    decisionId: safeUuid<"caseLawDecision">("decision_id").notNull(),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
  },
  (t) => [
    p.index("case_law_decision_retired_slugs_decision_idx").on(t.decisionId),
    p
      .foreignKey({
        columns: [t.decisionId],
        foreignColumns: [caseLawDecisions.id],
        name: "case_law_decision_retired_slugs_decision_id_fk",
      })
      .onDelete("cascade"),
    p.check("case_law_decision_retired_slugs_slug_shape", sql`${t.slug} <> ''`),
    ...globalCaseLawPolicies(),
    ...publicLawReaderPolicies(),
    // The slug trigger runs for the owner's decision writes too.
    p.pgPolicy("case_law_decision_retired_slugs_owner", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_decision_retired_slugs'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_decision_retired_slugs'::regclass)`,
    }),
  ],
);

/** Exact source identities moved by a reversible decision-alias repair. */
export const caseLawDecisionAliasMovedIdentities = p.pgTable(
  "case_law_decision_alias_moved_identities",
  {
    retiredDecisionId: safeUuid<"caseLawDecision">(
      "retired_decision_id",
    ).notNull(),
    sourceId: safeUuid<"caseLawSource">("source_id").notNull(),
    sourceDocumentId: p
      .varchar("source_document_id", { length: 1024 })
      .notNull(),
  },
  (t) => [
    p.primaryKey({
      columns: [t.retiredDecisionId, t.sourceId, t.sourceDocumentId],
      name: "case_law_decision_alias_moved_identities_pk",
    }),
    p
      .foreignKey({
        name: "case_law_decision_alias_moved_identities_alias_fk",
        columns: [t.retiredDecisionId],
        foreignColumns: [caseLawDecisionAliases.retiredDecisionId],
      })
      .onDelete("cascade"),
    ...caseLawIngestionOnlyPolicies(),
  ],
);

/**
 * Documents a publisher serves under their own id that belong inside another
 * decision's document: SAOS publishes the written reasons of a ruling apart
 * from it. See `DecisionSupplement`.
 *
 * The row keeps the supplement's parsed text so every later write of its
 * judgment can compose it again: the judgment's own observation carries none
 * of it. `decisionId` names the judgment whose stored document includes this
 * supplement, and `mergedSourceHash` the version it included; a supplement
 * with no judgment is parked and waits for one. The judgment is found by
 * `(source, court, docket, language)` and the target's types and date, which
 * is why that tuple is indexed.
 */
export const caseLawDecisionSupplements = p.pgTable(
  "case_law_decision_supplements",
  {
    sourceId: safeUuid<"caseLawSource">("source_id").notNull(),
    sourceDocumentId: p
      .varchar("source_document_id", { length: 256 })
      .notNull(),
    kind: p.varchar({ length: 16, enum: DECISION_SUPPLEMENT_KINDS }).notNull(),
    caseNumber: p.varchar("case_number", { length: 256 }).notNull(),
    court: p.varchar({ length: 512 }).notNull(),
    language: p.varchar({ length: 8 }).notNull(),
    /** The supplement's own date, and so the latest its judgment can carry. */
    latestDecisionDate: p.date("latest_decision_date"),
    /** The decision types a judgment it joins may carry. */
    judgmentDecisionTypes: p
      .varchar("judgment_decision_types", { length: 128 })
      .array()
      .notNull(),
    fulltext: p.text(),
    documentAst: jsonb("document_ast")
      .$type<DocumentAst | EmptyAst>()
      .notNull(),
    sourceHash: p.varchar("source_hash", { length: 64 }).notNull(),
    sourceUrl: p.varchar("source_url", { length: 2048 }),
    documentUrl: p.varchar("document_url", { length: 2048 }),
    metadata: jsonb().$type<Record<string, unknown>>().notNull(),
    sourceRawS3Key: p.varchar("source_raw_s3_key", { length: 512 }),
    sourceRawContentType: p.varchar("source_raw_content_type", {
      length: 128,
    }),
    decisionId: safeUuid<"caseLawDecision">("decision_id"),
    mergedSourceHash: p.varchar("merged_source_hash", { length: 64 }),
    observedAt: timestamptz("observed_at").notNull(),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
    updatedAt: timestamptz("updated_at").defaultNow().notNull(),
  },
  (t) => [
    p.primaryKey({
      columns: [t.sourceId, t.sourceDocumentId],
      name: "case_law_decision_supplements_pk",
    }),
    // Named here: the derived names run past PostgreSQL's identifier limit.
    p
      .foreignKey({
        name: "case_law_decision_supplements_source_fk",
        columns: [t.sourceId],
        foreignColumns: [caseLawSources.id],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "case_law_decision_supplements_decision_fk",
        columns: [t.decisionId],
        foreignColumns: [caseLawDecisions.id],
      })
      .onDelete("set null"),
    p
      .index("case_law_decision_supplements_target_idx")
      .on(t.sourceId, t.court, t.caseNumber, t.language),
    p
      .index("case_law_decision_supplements_decision_idx")
      .on(t.decisionId)
      .where(isNotNull(t.decisionId)),
    p.check(
      "case_law_decision_supplements_kind_values",
      sql`${t.kind} IN (${sql.join(
        DECISION_SUPPLEMENT_KINDS.map((kind) => sql`${kind}`),
        sql`, `,
      )})`,
    ),
    // A merged supplement names the version its judgment composed. The
    // reverse is allowed: a judgment deleted from under a merged supplement
    // nulls `decision_id` and leaves the hash, which reads as parked.
    p.check(
      "case_law_decision_supplements_merged_has_hash",
      sql`${t.decisionId} IS NULL OR ${t.mergedSourceHash} IS NOT NULL`,
    ),
    ...caseLawIngestionOnlyPolicies(),
  ],
);

/**
 * A source's record that enriches a decision another source holds, instead
 * of becoming a second row of the same decision. See
 * `HeldDecisionAttachment`.
 *
 * Keyed by the record's own publisher identity, so a re-observation finds
 * it, and naming the host decision by id. `host_decision_id` has no foreign
 * key: a host retired into another decision keeps resolving through
 * `case_law_decision_aliases`, and a host erased or deleted leaves the record
 * parked rather than cleared, so the census can name it. The host decision's
 * own row is never written by an attachment; the record's reporter citations
 * reach it only as declared identifier rows.
 */
export const caseLawHeldDecisionAttachments = p.pgTable(
  "case_law_held_decision_attachments",
  {
    sourceId: safeUuid<"caseLawSource">("source_id").notNull(),
    sourceDocumentId: p
      .varchar("source_document_id", { length: 256 })
      .notNull(),
    /**
     * What named the host: the stated ECLI, or court, docket and date; or,
     * for a record parked for review, court and docket under another date.
     */
    matchBasis: p
      .varchar("match_basis", { length: 32, enum: HELD_DECISION_MATCH_BASES })
      .notNull(),
    /**
     * The decision the record enriches. Null while it is ambiguous: several
     * held decisions matched, they are listed in `candidate_decision_ids`,
     * and the record is parked with no row of its own.
     */
    hostDecisionId: safeUuid<"caseLawDecision">("host_decision_id"),
    /**
     * When the host was found erased or redacted. A takedown covers every
     * publisher's copy of the decision, so the record stays parked and is
     * never written as a decision of its own.
     */
    hostWithdrawnAt: timestamptz("host_withdrawn_at"),
    /**
     * The held decisions an ambiguous record matched, for its operator: up
     * to `HELD_DECISION_AMBIGUOUS_CANDIDATES_MAX`, none when more matched.
     */
    candidateDecisionIds: p
      .uuid("candidate_decision_ids")
      .array()
      .$type<SafeId<"caseLawDecision">>()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    /**
     * The adapter's typed metadata, as its declared schema validated it.
     * Null once the host is withdrawn: the takedown covers it.
     */
    metadata: jsonb().$type<Record<string, unknown>>(),
    /** The identity check that admitted this association, independently of document contents. */
    matchEvidence: jsonb("match_evidence").$type<HeldDecisionMatchEvidence>(),
    /** The publisher's printed part boundaries and actual headnote or subject tags. */
    documentPart: jsonb("document_part").$type<CollectionDocumentPart>(),
    /** Immutable complete corpus payload retained under the exact host's erasure prefix. */
    documentBodyS3Key: p.varchar("document_body_s3_key", { length: 512 }),
    documentBodySha256: p.varchar("document_body_sha256", { length: 64 }),
    /** The identifier rows this record declared on its host. */
    declaredIdentifiers: jsonb("declared_identifiers")
      .$type<HeldDecisionDeclaredIdentifier[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    sourceUrl: p.varchar("source_url", { length: 2048 }),
    sourceHash: p.varchar("source_hash", { length: 64 }).notNull(),
    /** The record's raw payload, kept under its host decision's raw prefix. */
    sourceRawS3Key: p.varchar("source_raw_s3_key", { length: 512 }),
    sourceRawContentType: p.varchar("source_raw_content_type", {
      length: 128,
    }),
    observedAt: timestamptz("observed_at").notNull(),
    /** The source's observation order of this state; only a later one replaces it. */
    observationOrder: p
      .bigint("observation_order", { mode: "bigint" })
      .notNull(),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
    updatedAt: timestamptz("updated_at").defaultNow().notNull(),
  },
  (t) => [
    p.primaryKey({
      columns: [t.sourceId, t.sourceDocumentId],
      name: "case_law_held_decision_attachments_pk",
    }),
    p
      .foreignKey({
        name: "case_law_held_decision_attachments_source_fk",
        columns: [t.sourceId],
        foreignColumns: [caseLawSources.id],
      })
      .onDelete("cascade"),
    p
      .index("case_law_held_decision_attachments_host_idx")
      .on(t.hostDecisionId)
      .where(isNotNull(t.hostDecisionId)),
    // The redistribution mirror's sweep for a withheld source that still
    // declares identifiers on a host; built online.
    p
      .index("case_law_held_decision_attachments_declaring_idx")
      .on(t.sourceId, t.sourceDocumentId)
      .where(sql`${t.declaredIdentifiers} <> '[]'::jsonb`),
    p.check(
      "case_law_held_decision_attachments_basis_values",
      sql`${t.matchBasis} IN (${sql.join(
        HELD_DECISION_MATCH_BASES.map((basis) => sql`${basis}`),
        sql`, `,
      )})`,
    ),
    // An ambiguous record names no host and lists its candidates (none when
    // more matched than are listed); an attached or withdrawn one names its
    // host and no candidates.
    p.check(
      "case_law_held_decision_attachments_host_shape",
      sql`${t.hostDecisionId} IS NULL OR cardinality(${t.candidateDecisionIds}) = 0`,
    ),
    // A docket held only under another date never names a host: the record
    // waits for review with its candidates listed.
    p.check(
      "case_law_held_decision_attachments_review_shape",
      sql`${t.matchBasis} NOT IN (${HELD_DECISION_MATCH_BASIS.COURT_DOCKET_OTHER_DATE}, ${HELD_DECISION_MATCH_BASIS.SOURCE_POLICY}) OR ${t.hostDecisionId} IS NULL`,
    ),
    // A withdrawn host's takedown leaves nothing of the record but its key.
    p.check(
      "case_law_held_decision_attachments_withdrawn_shape",
      sql`${t.hostWithdrawnAt} IS NULL OR (${t.hostDecisionId} IS NOT NULL AND ${t.metadata} IS NULL AND ${t.sourceRawS3Key} IS NULL)`,
    ),
    p.check(
      "case_law_held_decision_attachments_document_shape",
      sql`(${t.documentBodyS3Key} IS NULL) = (${t.documentBodySha256} IS NULL)
        AND (${t.documentBodyS3Key} IS NULL OR (${t.documentPart} IS NOT NULL
          AND ${t.hostDecisionId} IS NOT NULL AND ${t.hostWithdrawnAt} IS NULL
          AND (${t.matchEvidence}->>'status') IS NOT DISTINCT FROM 'matched'))
        AND (${t.hostWithdrawnAt} IS NULL OR (${t.documentPart} IS NULL
          AND ${t.documentBodyS3Key} IS NULL AND ${t.documentBodySha256} IS NULL))`,
    ),
    ...caseLawIngestionOnlyPolicies(),
  ],
);

/** Only exact, live official collection attachments admitted by a visible host. */
export const caseLawCollectionBodies = p
  .pgView("case_law_collection_bodies", {
    hostDecisionId: safeUuid<"caseLawDecision">("host_decision_id").notNull(),
    collectionSourceId: safeUuid<"caseLawSource">(
      "collection_source_id",
    ).notNull(),
    collectionDocumentId: p
      .varchar("collection_document_id", { length: 256 })
      .notNull(),
    sourceUrl: p.varchar("source_url", { length: 2048 }),
    retrievedAt: timestamptz("retrieved_at").notNull(),
    detailRawS3Key: p.varchar("detail_raw_s3_key", { length: 512 }),
    detailRawContentType: p.varchar("detail_raw_content_type", { length: 128 }),
    documentPart: jsonb("document_part").$type<CollectionDocumentPartRead>(),
    documentBodyS3Key: p.varchar("document_body_s3_key", { length: 512 }),
    documentBodySha256: p.varchar("document_body_sha256", { length: 64 }),
    origin: p
      .varchar("origin", { enum: ["canonical-own-row", "attachment"] })
      .notNull(),
  })
  .with({ securityBarrier: true }).as(sql`
  SELECT host.id AS host_decision_id,
    attachment.source_id AS collection_source_id,
    attachment.source_document_id AS collection_document_id,
    attachment.source_url,
    attachment.observed_at AS retrieved_at,
    CASE WHEN attachment.source_raw_s3_key ~ (
      '^case-law/raw/[0-9a-f-]{36}/documents/' || attachment.host_decision_id::text || '/payloads/[0-9a-f]{64}$'
    ) THEN attachment.source_raw_s3_key END AS detail_raw_s3_key,
    attachment.source_raw_content_type AS detail_raw_content_type,
    attachment.document_part - 'legalSentence' AS document_part,
    CASE WHEN attachment.document_body_s3_key ~ (
      '^case-law/raw/[0-9a-f-]{36}/documents/' || attachment.host_decision_id::text || '/payloads/[0-9a-f]{64}$'
    ) AND right(attachment.document_body_s3_key, 64) = attachment.document_body_sha256
      AND attachment.match_evidence->>'status' = 'matched'
      THEN attachment.document_body_s3_key END AS document_body_s3_key,
    attachment.document_body_sha256,
    CASE WHEN attachment.source_id = host.source_id
      AND attachment.source_document_id = host.source_document_id
      THEN 'canonical-own-row' ELSE 'attachment' END::varchar AS origin
  FROM case_law_held_decision_attachments AS attachment
  JOIN case_law_decisions AS host
    ON host.id = attachment.host_decision_id
  JOIN case_law_sources AS host_source ON host_source.id = host.source_id
  JOIN case_law_sources AS collection_source ON collection_source.id = attachment.source_id
  WHERE attachment.host_withdrawn_at IS NULL
    AND ${sql.raw(publishedCaseLawDecisionSqlFor("host"))}
    AND ((collection_source.adapter_key = 'cz-ns-sbirka'
        AND (attachment.match_evidence IS NULL OR attachment.match_evidence->>'status' = 'matched'))
      OR (attachment.document_part IS NOT NULL AND attachment.match_evidence->>'status' = 'matched'))
    AND ${redistributableCaseLawSourceFor(sql`host_source.descriptor`)}
    AND ${redistributableCaseLawSourceFor(sql`collection_source.descriptor`)}
  UNION ALL
  SELECT host.id AS host_decision_id,
    attachment.source_id AS collection_source_id,
    attachment.source_document_id AS collection_document_id,
    attachment.source_url,
    attachment.observed_at AS retrieved_at,
    CASE WHEN attachment.source_raw_s3_key ~ (
      '^case-law/raw/[0-9a-f-]{36}/documents/' || attachment.host_decision_id::text || '/payloads/[0-9a-f]{64}$'
    ) THEN attachment.source_raw_s3_key END AS detail_raw_s3_key,
    attachment.source_raw_content_type AS detail_raw_content_type,
    attachment.document_part - 'legalSentence' AS document_part,
    CASE WHEN attachment.document_body_s3_key ~ (
      '^case-law/raw/[0-9a-f-]{36}/documents/' || attachment.host_decision_id::text || '/payloads/[0-9a-f]{64}$'
    ) AND right(attachment.document_body_s3_key, 64) = attachment.document_body_sha256
      AND attachment.match_evidence->>'status' = 'matched'
      THEN attachment.document_body_s3_key END AS document_body_s3_key,
    attachment.document_body_sha256,
    'attachment'::varchar AS origin
  FROM case_law_held_decision_attachments AS attachment
  JOIN case_law_decision_aliases AS alias
    ON alias.retired_decision_id = attachment.host_decision_id
  JOIN case_law_decisions AS host
    ON host.id = alias.canonical_decision_id
  JOIN case_law_sources AS host_source ON host_source.id = host.source_id
  JOIN case_law_sources AS collection_source ON collection_source.id = attachment.source_id
  WHERE attachment.host_withdrawn_at IS NULL
    AND ${sql.raw(publishedCaseLawDecisionSqlFor("host"))}
    AND ((collection_source.adapter_key = 'cz-ns-sbirka'
        AND (attachment.match_evidence IS NULL OR attachment.match_evidence->>'status' = 'matched'))
      OR (attachment.document_part IS NOT NULL AND attachment.match_evidence->>'status' = 'matched'))
    AND ${redistributableCaseLawSourceFor(sql`host_source.descriptor`)}
    AND ${redistributableCaseLawSourceFor(sql`collection_source.descriptor`)}
`);

/**
 * A court's own legal sentences about a published decision, with the record
 * they come from. They are not text of the decision, and leave this view as
 * soon as their source or the decision's stops allowing redistribution.
 */
export const caseLawCourtSentences = p
  .pgView("case_law_court_sentences", {
    hostDecisionId: safeUuid<"caseLawDecision">("host_decision_id").notNull(),
    sourceId: safeUuid<"caseLawSource">("source_id").notNull(),
    sourceDocumentId: p
      .varchar("source_document_id", { length: 256 })
      .notNull(),
    sourceUrl: p.varchar("source_url", { length: 2048 }),
    retrievedAt: timestamptz("retrieved_at").notNull(),
    /** Parsed by `storedCourtSentences`, the one reader of both columns. */
    sentences: jsonb().$type<unknown>(),
    keywords: jsonb().$type<unknown>(),
  })
  .with({ securityBarrier: true })
  .as(courtSentenceRowsSql());

/**
 * Exact corpus-object keys reserved before an external PUT. This deliberately
 * has no foreign key: a redaction or source deletion must not remove the
 * cleanup ownership record before the root scheduler has erased its objects.
 */
export const caseLawCorpusUploadIntents = p.pgTable(
  "case_law_corpus_upload_intents",
  {
    id: pUuid<"caseLawCorpusUploadIntent">().primaryKey(),
    decisionId: safeUuid<"caseLawDecision">("decision_id").notNull(),
    textS3Key: p.varchar("text_s3_key", { length: 512 }).notNull(),
    normalizedS3Key: p
      .varchar("normalized_s3_key", {
        length: 512,
      })
      .notNull(),
    astS3Key: p.varchar("ast_s3_key", { length: 512 }).notNull(),
    /**
     * The pack the three addresses above are members of, or null when they
     * name standalone objects. Cleanup asks "does anything still reference
     * this pack?" by equality on this column and on
     * {@link caseLawCorpusPackRefs}.
     */
    packKey: p.varchar("pack_key", { length: 512 }),
    /**
     * The bulk load shard this was reserved for, or null for every other
     * writer. A load stopped without releasing its reservations resumes the
     * shard under the same name and takes them over, where any other writer
     * waits for their lease to end.
     */
    reservedFor: p.varchar("reserved_for", { length: 256 }),
    status: p
      .varchar({
        length: 16,
        enum: CASE_LAW_CORPUS_UPLOAD_INTENT_STATUSES,
      })
      .default(CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.ACTIVE)
      .notNull(),
    leaseExpiresAt: timestamptz("lease_expires_at").notNull(),
    cleanupAttemptCount: p
      .integer("cleanup_attempt_count")
      .default(0)
      .notNull(),
    nextCleanupAt: timestamptz("next_cleanup_at"),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
  },
  (t) => [
    p
      .uniqueIndex("case_law_corpus_upload_intents_active_decision_uidx")
      .on(t.decisionId)
      .where(eq(t.status, CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.ACTIVE)),
    p
      .index("case_law_corpus_upload_intents_cleanup_due_idx")
      .on(t.nextCleanupAt, t.id)
      .where(eq(t.status, CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.CLEANUP)),
    p
      .index("case_law_corpus_upload_intents_active_lease_idx")
      .on(t.leaseExpiresAt, t.id)
      .where(eq(t.status, CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS.ACTIVE)),
    p.check(
      "case_law_corpus_upload_intents_status_values",
      sql`${t.status} IN (${sql.join(CASE_LAW_CORPUS_UPLOAD_INTENT_STATUS_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "case_law_corpus_upload_intents_cleanup_schedule",
      sql`${t.status} <> 'cleanup' OR ${t.nextCleanupAt} IS NOT NULL`,
    ),
    p.check(
      "case_law_corpus_upload_intents_cleanup_attempts_nonnegative",
      sql`${t.cleanupAttemptCount} >= 0`,
    ),
    p.index("case_law_corpus_upload_intents_pack_idx").on(t.packKey),
    ...caseLawIngestionOnlyPolicies(),
  ],
);

/**
 * Which pack each stored corpus pointer addresses.
 *
 * A pack outlives the write that created it and is shared by the documents
 * of one batch, so "is this pack still referenced?" cannot be answered from
 * the pointer columns: they hold addresses, and a prefix match over them
 * would need pattern indexes on the decisions table — which would also cost
 * every pointer rewrite the index maintenance it avoids today. These rows
 * carry the same fact as an equality lookup, written in the transaction that
 * writes the pointer and removed with it.
 */
export const caseLawCorpusPackRefs = p.pgTable(
  "case_law_corpus_pack_refs",
  {
    decisionId: safeUuid<"caseLawDecision">("decision_id").notNull(),
    kind: p
      .varchar({ length: 16, enum: CASE_LAW_CORPUS_PACK_MEMBER_KINDS })
      .notNull(),
    packKey: p.varchar("pack_key", { length: 512 }).notNull(),
    location: p.varchar({ length: 512 }).notNull(),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
  },
  (t) => [
    p.primaryKey({
      name: "case_law_corpus_pack_refs_pk",
      columns: [t.decisionId, t.kind],
    }),
    p.index("case_law_corpus_pack_refs_pack_idx").on(t.packKey),
    p.check(
      "case_law_corpus_pack_refs_kind_values",
      sql`${t.kind} IN (${sql.join(CASE_LAW_CORPUS_PACK_MEMBER_KIND_SQL_VALUES, sql`, `)})`,
    ),
    ...caseLawIngestionOnlyPolicies(),
  ],
);

/**
 * Locations a reader must refuse, whatever the object behind them still
 * holds.
 *
 * A standalone corpus object is erased by deleting it. A member of a pack
 * cannot be: the pack carries other documents' payloads, and rewriting it on
 * every erasure would rewrite every surviving member with it. The erasure
 * records the member's address here instead, and every corpus read consults
 * this table before it fetches a range, so the erased bytes stop being
 * readable at the moment of the erasure. Reclaiming the bytes is a later,
 * separate rewrite of the pack; this table is what makes the erasure
 * immediate.
 */
export const caseLawCorpusTombstones = p.pgTable(
  "case_law_corpus_tombstones",
  {
    location: p.varchar({ length: 512 }).primaryKey(),
    /**
     * The pack the denied address sits in. Carried rather than parsed out of
     * the address, so the packs that owe a rewrite are an indexed listing:
     * until one is rewritten, the erased bytes are still inside it.
     */
    packKey: p.varchar("pack_key", { length: 512 }).notNull(),
    decisionId: safeUuid<"caseLawDecision">("decision_id").notNull(),
    reason: p
      .varchar({ length: 32, enum: CASE_LAW_CORPUS_TOMBSTONE_REASONS })
      .notNull(),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
  },
  (t) => [
    p.index("case_law_corpus_tombstones_decision_idx").on(t.decisionId),
    p.index("case_law_corpus_tombstones_pack_idx").on(t.packKey),
    p.check(
      "case_law_corpus_tombstones_reason_values",
      sql`${t.reason} IN (${sql.join(CASE_LAW_CORPUS_TOMBSTONE_REASON_SQL_VALUES, sql`, `)})`,
    ),
    ...globalCaseLawPolicies(),
    ...publicLawReaderPolicies(),
    ...caseLawAnalysisWriterReadPolicies(),
    ...caseLawAnalysisReaderPolicies(),
    ...corpusSampleReaderPolicies(),
  ],
);

/**
 * Decisions whose raw objects are owed a sweep.
 *
 * A raw write is not inside the transaction that decides whether it may
 * stand, so an erasure can finish while a write that started before it is
 * still in flight, and a write whose row never lands leaves objects no row
 * names. Each such case is recorded here, in the transaction that learns of
 * it, and the sweeper deletes the decision's raw prefix whenever the decision
 * is erased or has no row. An entry is retired only after `settleAfter`, by
 * which every write that could have started before it is over, and once its
 * source holds no object of the older source-wide layout.
 *
 * No foreign key, for the reason the upload intents carry none: the record
 * must outlive a row that is being erased or a source that is being removed.
 */
export const caseLawRawSweeps = p.pgTable(
  "case_law_raw_sweeps",
  {
    decisionId: safeUuid<"caseLawDecision">("decision_id").primaryKey(),
    sourceId: safeUuid<"caseLawSource">("source_id").notNull(),
    settleAfter: timestamptz("settle_after").notNull(),
    nextAttemptAt: timestamptz("next_attempt_at").notNull(),
    attemptCount: p.integer("attempt_count").default(0).notNull(),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
  },
  (t) => [
    p.index("case_law_raw_sweeps_due_idx").on(t.nextAttemptAt, t.decisionId),
    p.check(
      "case_law_raw_sweeps_attempts_nonnegative",
      sql`${t.attemptCount} >= 0`,
    ),
    ...caseLawIngestionOnlyPolicies(),
  ],
);

/**
 * Per-slice crawl coverage: what a court said a slice contains against what
 * the crawl stored for it.
 *
 * Without this, a partial crawl is indistinguishable from a quiet day, and
 * the loss is silent and permanent — a forward-only cursor never revisits.
 * A row per slice makes the shortfall queryable, so re-crawls target the
 * slices that are actually short instead of re-running whole years.
 */
export const caseLawCoverageSlices = p.pgTable(
  "case_law_coverage_slices",
  {
    id: pUuid<"caseLawCoverageSlice">().primaryKey(),
    sourceId: safeUuid<"caseLawSource">("source_id")
      .notNull()
      .references(() => caseLawSources.id, { onDelete: "cascade" }),
    /** The crawl slice, e.g. an ISO day for date-cursor adapters. */
    slice: p.varchar({ length: 64 }).notNull(),
    /**
     * The source's own count for this slice; null while the slice has never
     * been listed successfully (see `walkError`).
     */
    reported: p.integer(),
    /** What the crawl produced for it; null with `reported`. */
    collected: p.integer(),
    checkedAt: timestamptz("checked_at").defaultNow().notNull(),
    /**
     * When the first page of a verified publication range was requested. On a
     * slice whose later walk is unfinished, when it was last read before that
     * walk, since `checkedAt` then holds the never-read stamp.
     */
    proofObservedAt: timestamptz("proof_observed_at"),
    /**
     * Why the last listing walk of this slice failed, null when it listed.
     * A row is either counted or failed, never neither: a slice the publisher
     * cannot list is still recorded, so the historical sweep moves past it
     * and the retry arm owns it instead.
     */
    walkError: p.text("walk_error"),
    /**
     * The UTC day `documentRequests` counts, for a source's whole-source
     * slice; null on every other slice. Written with it, by the walk's
     * reservation alone.
     */
    documentRequestDay: p.date("document_request_day"),
    /**
     * Document requests the slice's walks reserved on `documentRequestDay`,
     * against the source's declared daily ceiling. Charged before each
     * request, so a walk cut short never under-counts.
     */
    documentRequests: p.integer("document_requests"),
  },
  (t) => [
    p
      .uniqueIndex("case_law_coverage_slices_source_slice_idx")
      .on(t.sourceId, t.slice),
    // The reconciliation pass reads only the short slices, so the index
    // covers that arm and shrinks as gaps close.
    p
      .index("case_law_coverage_slices_short_idx")
      .on(t.sourceId, t.slice)
      .where(sql`${t.collected} < ${t.reported}`),
    // The retry arm reads failed rows oldest-checked first.
    p
      .index("case_law_coverage_slices_failed_idx")
      .on(t.sourceId, t.checkedAt)
      .where(sql`${t.walkError} IS NOT NULL`),
    p.check(
      "case_law_coverage_slices_counts_pair",
      sql`(${t.reported} IS NULL) = (${t.collected} IS NULL)`,
    ),
    p.check(
      "case_law_coverage_slices_counted_or_failed",
      sql`${t.reported} IS NOT NULL OR ${t.walkError} IS NOT NULL`,
    ),
    ...globalCaseLawPolicies(),
    ...publicLawReaderPolicies(),
  ],
);

const RECONCILIATION_WALK_PHASES = [
  "listing",
  "verification",
  "applying",
] as const;
const RECONCILIATION_WALK_PASSES = ["listing", "verification"] as const;

/** A source can hold one unfinished walk alongside its committed coverage. */
export const caseLawReconciliationWalks = p.pgTable(
  "case_law_reconciliation_walks",
  {
    id: pUuid<"caseLawReconciliationWalk">().primaryKey(),
    sourceId: safeUuid<"caseLawSource">("source_id")
      .notNull()
      .unique()
      .references(() => caseLawSources.id, { onDelete: "cascade" }),
    slice: p.varchar({ length: 64 }).notNull(),
    reason: p.text().$type<SliceWalkReason | "parked-retries">().notNull(),
    /** Adapter parser and source fingerprint revision used by this walk. */
    readerRevision: p.text("reader_revision").notNull(),
    /** Original first-page observation fence, retained through verification and application. */
    observedAt: timestamptz("observed_at").notNull(),
    /** Absolute expiry from the slice's ordinary freshness or retry window. */
    expiresAt: timestamptz("expires_at").notNull(),
    /**
     * When the load-governor hold that keeps the walk began, written only
     * while the walk was alive then; null when none keeps it. A held walk
     * outlives `expiresAt`, up to its maximum age, across process restarts.
     */
    heldAt: timestamptz("held_at"),
    /**
     * When its owner last resumed it from a hold. A hold that began before
     * this never marks the walk again.
     */
    resumedAt: timestamptz("resumed_at"),
    /** Phase the walk will next resume. The page counters describe this phase. */
    phase: p.text({ enum: RECONCILIATION_WALK_PHASES }).notNull(),
    pagesDone: p.integer("pages_done").notNull(),
    totalPages: p.integer("total_pages"),
    /** Application is ordered by the verified listing's first occurrence of each identity. */
    appliedThrough: p.integer("applied_through").notNull(),
  },
  (t) => [
    p.index("case_law_reconciliation_walks_expiry_idx").on(t.expiresAt),
    p.check(
      "case_law_reconciliation_walks_position",
      sql`${t.phase} IN (${sql.join(
        RECONCILIATION_WALK_PHASES.map((phase) => sql.raw(`'${phase}'`)),
        sql`, `,
      )}) AND ${t.pagesDone} >= 0 AND (${t.totalPages} IS NULL OR ${t.totalPages} >= ${t.pagesDone}) AND ${t.appliedThrough} >= 0`,
    ),
    ...globalCaseLawPolicies(),
  ],
);

/** Validated listing pages, dropped with their parent at settlement or discard. */
export const caseLawReconciliationWalkPages = p.pgTable(
  "case_law_reconciliation_walk_pages",
  {
    walkId: safeUuid<"caseLawReconciliationWalk">("walk_id").notNull(),
    pass: p.text({ enum: RECONCILIATION_WALK_PASSES }).notNull(),
    page: p.integer().notNull(),
    payload: jsonb().$type<ReconciliationSlicePage>().notNull(),
  },
  (t) => [
    p.primaryKey({ columns: [t.walkId, t.pass, t.page] }),
    p
      .foreignKey({
        name: "case_law_reconciliation_walk_pages_walk_fk",
        columns: [t.walkId],
        foreignColumns: [caseLawReconciliationWalks.id],
      })
      .onDelete("cascade"),
    p.check(
      "case_law_reconciliation_walk_pages_position",
      sql`${t.pass} IN (${sql.join(
        RECONCILIATION_WALK_PASSES.map((pass) => sql.raw(`'${pass}'`)),
        sql`, `,
      )}) AND ${t.page} >= 0`,
    ),
    ...caseLawIngestionOnlyPolicies(),
  ],
);

/** A request that may cross midnight reserves its next-day charge before dispatch. */
export const caseLawWholeSourceRolloverCharges = p.pgTable(
  "case_law_whole_source_rollover_charges",
  {
    id: pUuid<"caseLawWholeSourceRolloverCharge">().primaryKey(),
    sourceId: safeUuid<"caseLawSource">("source_id").notNull(),
    /** The next UTC request day is reserved at most once per source. */
    day: p.date().notNull(),
    cost: p.integer().notNull(),
  },
  (t) => [
    p
      .foreignKey({
        name: "case_law_whole_source_rollover_source_fk",
        columns: [t.sourceId],
        foreignColumns: [caseLawSources.id],
      })
      .onDelete("cascade"),
    p
      .unique("case_law_whole_source_rollover_source_day_uniq")
      .on(t.sourceId, t.day),
    p.index("case_law_whole_source_rollover_day_idx").on(t.day),
    p.check("case_law_whole_source_rollover_cost_positive", sql`${t.cost} > 0`),
    ...caseLawIngestionOnlyPolicies(),
  ],
);

/** Observations from complete publisher walks; retries replace one source/slice. */
export const caseLawCompletenessCensus = p.pgTable(
  "case_law_completeness_census",
  {
    sourceId: safeUuid<"caseLawSource">("source_id")
      .notNull()
      .references(() => caseLawSources.id, { onDelete: "cascade" }),
    slice: p.varchar({ length: 64 }).notNull(),
    /** Publisher slice year; null for a source with no publisher enumeration. */
    year: p.integer(),
    outcome: p.text({ enum: CENSUS_OUTCOMES }).notNull(),
    /** Extent of the publisher corpus represented by this observation, not a lifecycle. */
    scopeExtent: p
      .text("scope_status", { enum: CENSUS_SCOPE_STATUSES })
      .notNull(),
    /** Effective completeness denominator; outcome identifies its provenance. */
    publisherCount: p.integer("publisher_count"),
    /** Unmodified stated total, retained privately even when enumeration is larger. */
    publisherStatedCount: p.integer("publisher_stated_count"),
    /** Distinct listing identities plus entries without a usable identity. */
    enumeratedCount: p.integer("enumerated_count").notNull(),
    storedCount: p.integer("stored_count").notNull(),
    textCount: p.integer("text_count").notNull(),
    observedAt: timestamptz("observed_at").notNull(),
    scopeFirst: p.varchar("scope_first", { length: 64 }).notNull(),
    scopeLast: p.varchar("scope_last", { length: 64 }).notNull(),
    expectedSlices: p.integer("expected_slices").notNull(),
    /** Research evidence for this benchmark and its counting unit. */
    evidenceRef: p.text("evidence_ref").notNull(),
  },
  (t) => [
    p.primaryKey({ columns: [t.sourceId, t.slice] }),
    p
      .index("case_law_completeness_census_source_year_idx")
      .on(t.sourceId, t.year),
    p.check(
      "case_law_completeness_census_counts",
      sql`
      ${t.storedCount} >= 0 AND ${t.textCount} >= 0 AND ${t.textCount} <= ${t.storedCount}
      AND ${t.enumeratedCount} >= 0
      AND (${t.publisherStatedCount} IS NULL OR ${t.publisherStatedCount} >= 0)
      AND ${t.expectedSlices} > 0
      AND ${t.scopeExtent} IN (${sql.join(
        CENSUS_SCOPE_STATUSES.map((status) => sql`${status}`),
        sql`, `,
      )})
      AND ((${t.outcome} IN (${sql.join(
        CENSUS_COUNTED_OUTCOMES.map((outcome) => sql`${outcome}`),
        sql`, `,
      )}) AND ${t.publisherCount} >= 0 AND ${t.publisherCount} IS NOT NULL AND (${t.year} IS NOT NULL OR ${t.slice} LIKE '0000%'))
        OR (${t.outcome} = 'none-exposed' AND ${t.publisherCount} IS NULL))
      AND (${t.outcome} <> 'identity-unproven' OR ${t.publisherCount} >= ${t.enumeratedCount})
      AND (${t.outcome} <> 'publisher-count' OR (
        ${t.publisherStatedCount} IS NOT NULL
        AND ${t.publisherCount} = ${t.publisherStatedCount}
        AND ${t.publisherStatedCount} >= ${t.enumeratedCount}
      ))
      AND (${t.outcome} <> 'listing-enumerated' OR (
        ${t.publisherCount} = ${t.enumeratedCount}
        AND (${t.publisherStatedCount} IS NULL OR ${t.publisherStatedCount} < ${t.enumeratedCount})
      ))
    `,
    ),
    p.pgPolicy("public_law_reader_access", {
      for: "select",
      to: stellaPublicLawReader,
      using: sql`EXISTS (
        SELECT 1 FROM ${caseLawSources} AS census_source
        WHERE census_source.id = ${t.sourceId}
          AND ${redistributableCaseLawSourceFor(sql`census_source.descriptor`)}
      )`,
    }),
    p.pgPolicy("census_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_completeness_census'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_completeness_census'::regclass)`,
    }),
    ...globalCaseLawPolicies(),
  ],
);

/**
 * Durable retries and deliberate terminal dispositions for listed decisions.
 *
 * A parked row remembers when an unavailable document may be tried again.
 * Repetition cannot establish permanent absence: only an explicit unkeyable
 * outcome retires a listing and counts it as accounted for. Existing terminal
 * rows, including historical retry exhaustion, need a reset or listing revision.
 * Parked rows stay missing in coverage while the rest of a slice progresses.
 * Source-scoped identity prevents duplicate retries of the same listing.
 */
export const RECONCILIATION_ITEM_STATUSES = [
  "parked",
  "terminal",
  "owed",
] as const;

export const RECONCILIATION_ITEM_STATUS = {
  /** Awaiting its next attempt after a failed one; `next_attempt_at` says when. */
  PARKED: RECONCILIATION_ITEM_STATUSES[0],
  /** Deliberately retired; nothing re-attempts this on its own. */
  TERMINAL: RECONCILIATION_ITEM_STATUSES[1],
  /**
   * Named by a proven listing and never tried: due at once, no attempt spent,
   * no backoff, and no failure. Its first failed attempt parks it.
   */
  OWED: RECONCILIATION_ITEM_STATUSES[2],
} as const;

/** The statuses the due-retry read fetches: everything not retired. */
export const RECONCILIATION_OPEN_ITEM_STATUSES = [
  RECONCILIATION_ITEM_STATUS.PARKED,
  RECONCILIATION_ITEM_STATUS.OWED,
] as const;

export type ReconciliationItemStatus =
  (typeof RECONCILIATION_ITEM_STATUS)[keyof typeof RECONCILIATION_ITEM_STATUS];

export const RECONCILIATION_MAX_REVIVALS = 2;

export const caseLawReconciliationItems = p.pgTable(
  "case_law_reconciliation_items",
  {
    id: pUuid<"caseLawReconciliationItem">().primaryKey(),
    sourceId: safeUuid<"caseLawSource">("source_id")
      .notNull()
      .references(() => caseLawSources.id, { onDelete: "cascade" }),
    /** The slice the item was listed in; matches `case_law_coverage_slices`. */
    slice: p.varchar({ length: 64 }).notNull(),
    /** `document:<id>` or `case-number:<language>:<docket>`; see `listingIdentityKey`. */
    identityKey: p.varchar("identity_key", { length: 320 }).notNull(),
    /** The listing item verbatim, so a retry needs no second listing walk. */
    payload: jsonb().$type<unknown>().notNull(),
    /** Lazy listing revision fingerprint; null is a row written before revision tracking. */
    payloadHash: p.varchar("payload_hash", { length: 64 }),
    /** Lifetime terminal revivals; ordinary retry failures do not consume revivals. */
    revivalCount: p.integer("revival_count").default(0).notNull(),
    status: p
      .varchar({ length: 16, enum: RECONCILIATION_ITEM_STATUSES })
      .default(RECONCILIATION_ITEM_STATUS.PARKED)
      .notNull(),
    attempts: p.integer().default(0).notNull(),
    nextAttemptAt: timestamptz("next_attempt_at"),
    waitingOnPartHold: p.text("waiting_on_part_hold"),
    /** Error tags only; a raw message may carry more than an operator asked for. */
    lastError: p.text("last_error"),
    firstSeenAt: timestamptz("first_seen_at").defaultNow().notNull(),
    lastAttemptAt: timestamptz("last_attempt_at"),
    /** First-page time of the listing that last wrote the row, nullable for legacy rows. */
    listingObservedAt: timestamptz("listing_observed_at"),
  },
  (t) => [
    p
      .uniqueIndex("case_law_reconciliation_items_source_identity_idx")
      .on(t.sourceId, t.identityKey),
    // The due-retry read is the loop's highest-priority work unit, and it
    // asks only about parked rows; terminal ones are dead weight in it.
    p
      .index("case_law_reconciliation_items_due_idx")
      .on(t.sourceId, t.nextAttemptAt)
      .where(eq(t.status, RECONCILIATION_ITEM_STATUS.PARKED)),
    // The same read over owed rows too, which a proven listing writes by the
    // thousand for one slice.
    p
      .index("case_law_reconciliation_items_open_due_idx")
      .on(t.sourceId, t.nextAttemptAt)
      .where(inArray(t.status, [...RECONCILIATION_OPEN_ITEM_STATUSES])),
    // Settledness per slice: a slice is done when what is held plus what is
    // terminal accounts for everything the publisher listed.
    p
      .index("case_law_reconciliation_items_slice_idx")
      .on(t.sourceId, t.slice, t.status),
    // The accepted values are read off RECONCILIATION_ITEM_STATUS rather
    // than restated, so a new member cannot land without the database
    // learning about it.
    p.check(
      "case_law_reconciliation_items_status_values",
      sql`${t.status} IN (${sql.join(
        Object.values(RECONCILIATION_ITEM_STATUS).map((value) => sql`${value}`),
        sql`, `,
      )})`,
    ),
    p.check(
      "case_law_reconciliation_items_revival_count_bounded",
      sql`${t.revivalCount} >= 0 AND ${t.revivalCount} <= ${RECONCILIATION_MAX_REVIVALS}`,
    ),
    p.check(
      "case_law_reconciliation_items_attempts_nonnegative",
      sql`${t.attempts} >= 0`,
    ),
    // A parked row with no due time would never be selected again, which is
    // the silent version of terminal without the accounting terminal brings.
    p.check(
      "case_law_reconciliation_items_parked_is_scheduled",
      sql`${t.status} <> ${RECONCILIATION_ITEM_STATUS.PARKED} OR ${t.nextAttemptAt} IS NOT NULL`,
    ),
    ...globalCaseLawPolicies(),
    ...publicLawReaderPolicies(),
  ],
);

// The writer fence reads this actual column group, including its physical names.
const citationTextEvidenceColumns = {
  /** Exact original-coordinate windows used to classify the citation. */
  polarityEvidenceWindows: jsonb(
    "polarity_evidence_windows",
  ).$type<CitationEvidenceWindows>(),
  polarityConfidence: p.doublePrecision("polarity_confidence"),
  /** Explicit opinion part referred to by the citation. */
  citedPart: p
    .text("cited_part", { enum: CITED_PARTS })
    .notNull()
    .default(CITED_PART.NOT_STATED),
};
/** Durable ISIR proceeding withdrawal keys, independent of stored decisions. */
export const caseLawIsirStruckOffProceedings = p.pgTable(
  "case_law_isir_struck_off_proceedings",
  {
    sourceId: safeUuid<"caseLawSource">("source_id").notNull(),
    fileMark: p.varchar("file_mark", { length: 128 }).notNull(),
    courtCode: p.varchar("court_code", { length: 64 }).notNull(),
    actionId: p.bigint("action_id", { mode: "number" }).notNull(),
  },
  (t) => [
    p.primaryKey({
      name: "case_law_isir_struck_off_proceedings_pk",
      columns: [t.sourceId, t.fileMark, t.courtCode],
    }),
    p
      .foreignKey({
        name: "case_law_isir_struck_off_source_fk",
        columns: [t.sourceId],
        foreignColumns: [caseLawSources.id],
      })
      .onDelete("cascade"),
    ...caseLawIngestionOnlyPolicies(),
    p.pgPolicy("case_law_isir_struck_off_owner_read", {
      for: "select",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_isir_struck_off_proceedings'::regclass)`,
    }),
  ],
);

/** Removal work is physically separate from every listing worker version. */
export const caseLawRemovalReconciliationItems = p.pgTable(
  "case_law_removal_reconciliation_items",
  {
    id: pUuid<"caseLawRemovalReconciliationItem">().primaryKey(),
    sourceId: safeUuid<"caseLawSource">("source_id").notNull(),
    decisionId: safeUuid<"caseLawDecision">("decision_id").notNull(),
    kind: p.varchar({ length: 32, enum: REMOVAL_RETRY_KINDS }).notNull(),
    payload: jsonb().$type<unknown>().notNull(),
    attempts: p.integer().default(0).notNull(),
    nextAttemptAt: timestamptz("next_attempt_at").notNull(),
    lastError: p.text("last_error").notNull(),
    firstSeenAt: timestamptz("first_seen_at").defaultNow().notNull(),
    lastAttemptAt: timestamptz("last_attempt_at").notNull(),
  },
  (t) => [
    p
      .foreignKey({
        columns: [t.sourceId],
        foreignColumns: [caseLawSources.id],
        name: "case_law_removal_items_source_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [t.decisionId],
        foreignColumns: [caseLawDecisions.id],
        name: "case_law_removal_items_decision_fk",
      })
      .onDelete("cascade"),
    p
      .uniqueIndex("case_law_removal_items_source_decision_idx")
      .on(t.sourceId, t.decisionId),
    p
      .index("case_law_removal_items_due_idx")
      .on(t.sourceId, t.kind, t.nextAttemptAt, t.id),
    p.check(
      "case_law_removal_items_kind_values",
      sql`${t.kind} IN (${sql.join(
        REMOVAL_RETRY_KINDS.map((kind) => sql`${kind}`),
        sql`, `,
      )})`,
    ),
    p.check(
      "case_law_removal_items_attempts_nonnegative",
      sql`${t.attempts} >= 0`,
    ),
    ...globalCaseLawPolicies(),
  ],
);

/**
 * Who holds a withdrawn decision's text back: one row per owner and decision,
 * written in the mark's own transaction (`withdraw-document.ts`). Several
 * owners may hold one decision, all at its one withdrawal instant (a later
 * mark joins the first). Only an owner's own end clears the mark, and it
 * removes the holds at that instant with it, so every withdrawn row is named
 * by a hold at its instant and every hold names a row withdrawn at it
 * (`withdrawalHoldCensusQuery`).
 */
export const caseLawWithdrawalHolds = p.pgTable(
  "case_law_withdrawal_holds",
  {
    id: pUuid<"caseLawWithdrawalHold">().primaryKey(),
    /** The withdrawn decision. */
    decisionId: safeUuid<"caseLawDecision">("decision_id").notNull(),
    /** Its source, for the per-source counts. */
    sourceId: safeUuid<"caseLawSource">("source_id").notNull(),
    /** The withdrawal instant the owner holds, exactly as the row carries it. */
    since: timestamptz("since").notNull(),
    ownerKind: p
      .varchar("owner_kind", { length: 32, enum: WITHDRAWAL_HOLD_OWNERS })
      .notNull(),
    /**
     * The erased decision (an erasure), or the judgment the row went into (an
     * absorption).
     */
    ownerDecisionId: safeUuid<"caseLawDecision">("owner_decision_id").notNull(),
    state: p.varchar({ length: 32, enum: WITHDRAWAL_HOLD_STATES }).notNull(),
    /** Present exactly on a hold that cannot be rebuilt. */
    cannotRebuildReason: p.varchar("cannot_rebuild_reason", {
      length: 32,
      enum: CANNOT_REBUILD_REASONS,
    }),
    attempts: p.integer().default(0).notNull(),
    nextAttemptAt: timestamptz("next_attempt_at").notNull(),
    lastError: p.text("last_error"),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
  },
  (t) => [
    p
      .foreignKey({
        columns: [t.decisionId],
        foreignColumns: [caseLawDecisions.id],
        name: "case_law_withdrawal_holds_decision_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [t.sourceId],
        foreignColumns: [caseLawSources.id],
        name: "case_law_withdrawal_holds_source_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [t.ownerDecisionId],
        foreignColumns: [caseLawDecisions.id],
        name: "case_law_withdrawal_holds_owner_fk",
      })
      .onDelete("cascade"),
    p
      .uniqueIndex("case_law_withdrawal_holds_owner_decision_idx")
      .on(t.decisionId, t.ownerKind, t.ownerDecisionId),
    p
      .index("case_law_withdrawal_holds_owner_idx")
      .on(t.ownerKind, t.ownerDecisionId),
    p
      .index("case_law_withdrawal_holds_due_idx")
      .on(t.sourceId, t.ownerKind, t.state, t.nextAttemptAt, t.id),
    p.check(
      "case_law_withdrawal_holds_owner_values",
      sql`${t.ownerKind} IN (${sql.join(
        WITHDRAWAL_HOLD_OWNERS.map((owner) => sql`${owner}`),
        sql`, `,
      )})`,
    ),
    p.check(
      "case_law_withdrawal_holds_state_values",
      sql`${t.state} IN (${sql.join(
        WITHDRAWAL_HOLD_STATES.map((state) => sql`${state}`),
        sql`, `,
      )})`,
    ),
    p.check(
      "case_law_withdrawal_holds_reason_values",
      sql`${t.cannotRebuildReason} IS NULL OR ${t.cannotRebuildReason} IN (${sql.join(
        CANNOT_REBUILD_REASONS.map((reason) => sql`${reason}`),
        sql`, `,
      )})`,
    ),
    p.check(
      "case_law_withdrawal_holds_reason_state",
      sql`(${t.state} = ${WITHDRAWAL_HOLD_STATE.CANNOT_REBUILD}) = (${t.cannotRebuildReason} IS NOT NULL)`,
    ),
    p.check(
      "case_law_withdrawal_holds_attempts_nonnegative",
      sql`${t.attempts} >= 0`,
    ),
    ...globalCaseLawPolicies(),
  ],
);

/** Procedural review edges, independent of precedential citations and authority counts. */
export const caseLawDecisionReviews = p.pgTable(
  "case_law_decision_reviews",
  {
    reviewingDecisionId: safeUuid<"caseLawDecision">(
      "reviewing_decision_id",
    ).notNull(),
    /** Null while the reviewed judgment is absent or its identity remains ambiguous. */
    reviewedDecisionId: safeUuid<"caseLawDecision">("reviewed_decision_id"),
    reviewedCaseNumber: p
      .varchar("reviewed_case_number", { length: 256 })
      .notNull(),
    reviewedCitationKey: p
      .varchar("reviewed_citation_key", { length: 128 })
      .notNull(),
    reviewedDocketFamilyKey: p.text("reviewed_docket_family_key").notNull(),
    reviewedCourt: p.varchar("reviewed_court", { length: 512 }).notNull(),
    reviewedDecisionDate: p.date("reviewed_decision_date"),
    reviewedSheetNumber: p.varchar("reviewed_sheet_number", { length: 32 }),
    outcome: p.text({ enum: DECISION_REVIEW_OUTCOMES }).notNull(),
    source: p.text({ enum: DECISION_REVIEW_SOURCES }).notNull(),
    /** Classification of the retained source evidence, recomputed from parser input. */
    evidenceClassification: p
      .text("evidence_classification", {
        enum: DECISION_REVIEW_EVIDENCE_STATUSES,
      })
      .notNull(),
    /** Opening-formula targets retained when official metadata differs. */
    openingEvidence: jsonb("opening_evidence")
      .$type<
        Pick<
          DecisionReviewLink,
          | "reviewedCaseNumber"
          | "reviewedCourt"
          | "reviewedDecisionDate"
          | "outcome"
        >[]
      >()
      .notNull(),
    parserVersion: p.smallint("parser_version").notNull(),
  },
  (t) => [
    p
      .foreignKey({
        columns: [t.reviewingDecisionId],
        foreignColumns: [caseLawDecisions.id],
        name: "case_law_decision_reviews_reviewing_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [t.reviewedDecisionId],
        foreignColumns: [caseLawDecisions.id],
        name: "case_law_decision_reviews_reviewed_fk",
      })
      .onDelete("set null"),
    p
      .uniqueIndex("case_law_decision_reviews_identity_idx")
      .on(
        t.reviewingDecisionId,
        t.reviewedCourt,
        t.reviewedCaseNumber,
        sql`COALESCE(${t.reviewedDecisionDate}, '-infinity'::date)`,
      ),
    p
      .index("case_law_decision_reviews_reviewed_idx")
      .on(
        t.reviewedDecisionId,
        t.reviewingDecisionId,
        t.reviewedCourt,
        t.reviewedCaseNumber,
        t.reviewedDecisionDate,
      ),
    p
      .index("case_law_decision_reviews_target_idx")
      .on(t.reviewedCourt, t.reviewedDocketFamilyKey),
    p.check(
      "case_law_decision_reviews_distinct",
      sql`${t.reviewingDecisionId} IS DISTINCT FROM ${t.reviewedDecisionId}`,
    ),
    p.check(
      "case_law_decision_reviews_outcome_values",
      sql`${t.outcome} IN (${sql.join(
        DECISION_REVIEW_OUTCOMES.map((value) => sql.raw(`'${value}'`)),
        sql`, `,
      )})`,
    ),
    p.check(
      "case_law_decision_reviews_source_values",
      sql`${t.source} IN (${sql.join(
        DECISION_REVIEW_SOURCES.map((value) => sql.raw(`'${value}'`)),
        sql`, `,
      )})`,
    ),
    p.check(
      "case_law_decision_reviews_evidence_classification_values",
      sql`${t.evidenceClassification} IN (${sql.join(
        DECISION_REVIEW_EVIDENCE_STATUSES.map((value) => sql.raw(`'${value}'`)),
        sql`, `,
      )})`,
    ),
    ...globalCaseLawPolicies(),
    ...publicLawReaderPolicies(),
  ],
);

export const caseLawCitations = p.pgTable(
  "case_law_citations",
  {
    id: pUuid<"caseLawCitation">().primaryKey(),
    citingDecisionId: safeUuid<"caseLawDecision">("citing_decision_id")
      .notNull()
      .references(() => caseLawDecisions.id, { onDelete: "cascade" }),
    citedDecisionId: safeUuid<"caseLawDecision">(
      "cited_decision_id",
    ).references(() => caseLawDecisions.id, {
      onDelete: "set null",
    }),
    citationText: p.varchar("citation_text", { length: 512 }).notNull(),
    /** The jurisdiction-aware key for `citationText`, used to find its holder. */
    citationKey: p
      .varchar("citation_key", { length: 128 })
      .$type<CitationKey>(),
    /** Typed lookup identity; null only on rows written before its rollout. */
    identifierType: p
      .varchar("identifier_type", { length: 32 })
      .$type<DecisionIdentifierType>(),
    normalizedIdentifierValue: p.varchar("normalized_identifier_value", {
      length: DECISION_IDENTIFIER_MAX_LENGTH,
    }),
    /**
     * The match key of the citation's effective identifier
     * (`normalizedIdentifierValue`, else `citationKey`), as
     * `caseNumberMatchKey` folds it; null when the row has neither. Written
     * only by the `case_law_citations_identifier_match_key` trigger (see
     * `citation-identifier-match-key.ts`), so an arriving identifier finds the
     * citations it answers by an index probe instead of folding every
     * candidate. Rows stored before the column wait for the online repair.
     */
    identifierMatchKey: p.varchar("identifier_match_key", {
      length: DECISION_IDENTIFIER_MAX_LENGTH,
    }),
    /**
     * Whether this citation invokes authority or names the case's own
     * procedural history. Only `precedent` belongs in the citation graph:
     * the judgment under review is not an endorsement of it.
     *
     * Deliberately a plain string rather than a column-level union: the
     * union re-instantiates this table's type everywhere it is referenced,
     * including through the API surface into the web type graph, which
     * costs more than it buys. `citations_kind_values` keeps the database
     * honest and `CitationKind` types the write path.
     */
    kind: p.varchar({ length: 16 }).default("precedent").notNull(),
    /**
     * The decision-type word the citing text introduced the number with
     * ("nález sp. zn. …", "usnesením … č. j. …"), as a family from
     * `citation-decision-type-hint.ts`; null when the text did not say. The
     * resolver prefers a candidate of that type over any inference about
     * the file, which is what tells the nález from the orders that share
     * its docket number. Plain string for the same reason `kind` is.
     */
    citedDecisionTypeHint: p.varchar("cited_decision_type_hint", {
      length: 16,
    }),
    /**
     * The court phrase the citing text named, verbatim ("Krajského soudu v
     * Českých Budějovicích"); null when the sentence did not take the
     * standard form. See `citation-court-hint.ts`. The resolver matches it
     * against each candidate's court, which is what tells apart regional
     * dockets that several courts reuse.
     */
    citedCourtHint: p.varchar("cited_court_hint", { length: 128 }),
    /**
     * The country the citing text marked the cited court as belonging to
     * ("Najvyššieho súdu Českej republiky" is `CZE`), ISO alpha-3 with `CSK`
     * for Czechoslovakia; null when it named none. See
     * `citation-court-country.ts`. Czech and Slovak courts share docket
     * shapes, so this marker decides which corpus a citation resolves
     * against (`citation-jurisdiction-policy.ts`).
     */
    citedCourtCountry: p.varchar("cited_court_country", {
      length: 3,
      enum: CITATION_COURT_COUNTRIES,
    }),
    /**
     * The sheet within the case file the citing text named ("č. j. 8 As
     * 287/2020-33"); null when it printed none. See
     * `citation-sheet-number.ts`. One docket names a file, which can hold
     * several decisions, and the sheet is the last segment of the one
     * decision's ECLI — so this is what tells them apart where the docket
     * cannot. Kept off the dedup key on purpose: the same judgment cites one
     * decision by docket where it invokes the ruling and by file number
     * where it names the file, and those are one citation.
     */
    citedSheetNumber: p.varchar("cited_sheet_number", {
      length: CITATION_SHEET_NUMBER_MAX_LENGTH,
    }),
    /**
     * The decision date the citing sentence named ("ze dne 17. 2. 2021");
     * null when it named none. See `citation-decision-date.ts`. The resolver
     * compares it to each candidate's own `decision_date`, which separates
     * two decisions in one file that no sheet number accompanies.
     */
    citedDecisionDate: p.date("cited_decision_date"),
    /**
     * Outcome of the last resolution attempt. Split from the nullability of
     * `citedDecisionId` because a null foreign key cannot tell "not examined"
     * from "examined, nothing honest to link to": with both meanings on one
     * column the resolver's predicate never emptied and it re-examined the
     * permanent residue on every pass. See `citation-resolution-status.ts`.
     */
    resolutionStatus: p
      .text("resolution_status", { enum: CITATION_RESOLUTION_STATUSES })
      .notNull()
      .default(CITATION_RESOLUTION_STATUS.PENDING),
    /** When that outcome was decided; null until the row is first examined. */
    resolutionAttemptedAt: timestamptz("resolution_attempted_at"),
    /**
     * The rule that drew the edge of a `resolved` row; null otherwise, and
     * cleared whenever the row is reopened. A constant, not a foreign key:
     * the rules are code, and the column exists so each one's output can be
     * counted and audited. See `CITATION_RESOLUTION_RULES`.
     */
    resolutionRuleId: p.varchar("resolution_rule_id", { length: 32 }),
    sectionIndex: p.integer("section_index"),
    polarity: p.varchar("polarity", { length: 16 }),
    /** Reviewed doctrinal action; null until the citation is read. */
    doctrinalTreatment: p.varchar("doctrinal_treatment", {
      length: 16,
      enum: DOCTRINAL_TREATMENTS,
    }),
    /** Classifier tier or review that produced the persisted label. */
    polaritySource: p.text("polarity_source", {
      enum: CITATION_POLARITY_SOURCES,
    }),
    /** Version of the classifier that produced the evidence. */
    polarityClassifierVersion: p.text("polarity_classifier_version"),
    ...citationTextEvidenceColumns,
    polarityRuleId: safeUuid<"caseLawPolarityRule">(
      "polarity_rule_id",
    ).references(() => caseLawPolarityRules.id, {
      onDelete: "set null",
    }),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
  },
  (t) => [
    p.check(
      "citations_polarity_source_values",
      sql`${t.polaritySource} IN (${sql.join(
        CITATION_POLARITY_SOURCES.map((source) => sql`${source}`),
        sql.raw(","),
      )})`,
    ),
    p.check(
      "citations_cited_part_values",
      sql`${t.citedPart} IN (${sql.join(
        CITED_PARTS.map((part) => sql`${part}`),
        sql.raw(","),
      )})`,
    ),
    p.check(
      "citations_polarity_window_bounds",
      citationEvidenceWindowsValidSql(t.polarityEvidenceWindows),
    ),
    p.check(
      "citations_polarity_confidence_bounds",
      sql`${t.polarityConfidence} >= 0 AND ${t.polarityConfidence} <= 1`,
    ),
    p.index("case_law_citations_citing_page_idx").on(t.citingDecisionId, t.id),
    p
      .index("case_law_citations_cited_page_idx")
      .on(t.citedDecisionId, t.id)
      .where(isNotNull(t.citedDecisionId)),
    // The unclassified precedent citations in id order: a walk of the queue
    // keysets over this index and reads only the rows still in it.
    p
      .index("case_law_citations_polarity_pending_idx")
      .on(t.id)
      .where(sql`${t.polarity} IS NULL AND ${t.kind} = 'precedent'`),
    p
      .index("case_law_citations_doctrine_cited_idx")
      .on(t.citedDecisionId)
      .where(sql`${t.doctrinalTreatment} IN ('distinguishes', 'limits')`),
    // Rule -> citations, for retiring a rule and for its telemetry.
    p
      .index("case_law_citations_polarity_rule_idx")
      .on(t.polarityRuleId)
      .where(isNotNull(t.polarityRuleId)),
    // The burn-down index: the walk's keyset axis, restricted to the rows it
    // still has to examine. Ordered by citing decision because both id
    // families are uuidv7, so walking citations in that order reads the
    // decisions heap in insertion order rather than at random; `id` closes the
    // pair so the keyset is a strict total order and no row is served twice or
    // skipped. It shrinks to nothing as the corpus settles, which the old
    // `cited_decision_id IS NULL` predicate could never do.
    p
      .index("case_law_citations_pending_walk_idx")
      .on(t.citingDecisionId, t.id)
      .where(
        unsettledCitationSql({
          resolutionStatus: t.resolutionStatus,
          citedDecisionId: t.citedDecisionId,
          citationKey: t.citationKey,
        }),
      ),
    // The reverse direction: a decision whose key changes asks which citations
    // that key can now answer differently. Without it that question is a scan
    // of every citation, on the ingestion path, per stored decision.
    p
      .index("case_law_citations_reopenable_key_idx")
      .on(t.citationKey)
      .where(citationReopenableByKeySql(t.resolutionStatus)),
    p
      .index("case_law_citations_identifier_backfill_identity_idx")
      .on(
        effectiveCitationIdentifierTypeSql(t.identifierType),
        effectiveCitationIdentifierValueSql(
          t.normalizedIdentifierValue,
          t.citationKey,
        ),
      )
      .where(settledCitationSql(t.resolutionStatus)),
    // The reverse direction by match key (`case-number-match-key.ts`): the
    // citations an arriving key or identifier can answer, printed in either
    // year form. The identifier arms key the citation's effective identity,
    // as the reopen and backfill statements read it.
    p
      .index("case_law_citations_reopenable_match_key_page_idx")
      .on(caseNumberMatchKeySql(t.citationKey), t.id)
      .where(citationReopenableByKeySql(t.resolutionStatus)),
    p
      .index("case_law_citations_reopenable_match_key_idx")
      .on(caseNumberMatchKeySql(t.citationKey))
      .where(citationReopenableByKeySql(t.resolutionStatus)),
    p
      .index("case_law_citations_reopenable_identifier_match_key_idx")
      .on(
        effectiveCitationIdentifierTypeSql(t.identifierType),
        caseNumberMatchKeySql(
          effectiveCitationIdentifierValueSql(
            t.normalizedIdentifierValue,
            t.citationKey,
          ),
        ),
      )
      .where(citationReopenableByKeySql(t.resolutionStatus)),
    // The reverse direction by stored match key: the reopenable citations an
    // arriving identifier can answer, by an equality probe on the key the
    // trigger stored. See `citation-arrivals.ts`.
    p
      .index("case_law_citations_reopenable_stored_match_key_idx")
      .on(
        effectiveCitationIdentifierTypeSql(t.identifierType),
        t.identifierMatchKey,
      )
      .where(citationReopenableByKeySql(t.resolutionStatus)),
    // The rows stored before the key existed, in id order: the online repair
    // walks it and empties it, and a reopen reads it to know whether any row
    // still has to be matched by its folded columns.
    p
      .index("case_law_citations_identifier_match_key_pending_idx")
      .on(t.id)
      .where(
        citationIdentifierMatchKeyPendingSql({
          identifierMatchKey: t.identifierMatchKey,
          normalizedIdentifierValue: t.normalizedIdentifierValue,
          citationKey: t.citationKey,
        }),
      ),
    p
      .index("case_law_citations_identifier_backfill_match_key_idx")
      .on(
        effectiveCitationIdentifierTypeSql(t.identifierType),
        caseNumberMatchKeySql(
          effectiveCitationIdentifierValueSql(
            t.normalizedIdentifierValue,
            t.citationKey,
          ),
        ),
      )
      .where(settledCitationSql(t.resolutionStatus)),
    p.check(
      "citations_doctrinal_treatment_values",
      sql`${t.doctrinalTreatment} IN (${sql.join(DOCTRINAL_TREATMENT_SQL_VALUES, sql.raw(","))})`,
    ),
    p.check(
      "citations_polarity_values",
      sql`${t.polarity} IN (${sql.join(POLARITY_SQL_VALUES, sql.raw(","))})`,
    ),
    p.check(
      "citations_kind_values",
      sql`${t.kind} IN (${sql.join(CITATION_KIND_SQL_VALUES, sql.raw(","))})`,
    ),
    p.check(
      // Digits only, so the column holds a sheet number and never the tail of
      // whatever else a dash happened to precede.
      "citations_cited_sheet_number_shape",
      sql`${t.citedSheetNumber} ~ '^[0-9]+$'`,
    ),
    p.check(
      "citations_cited_court_country_values",
      sql`${t.citedCourtCountry} IN (${sql.join(CITATION_COURT_COUNTRY_SQL_VALUES, sql.raw(","))})`,
    ),
    p.check(
      "citations_cited_decision_type_hint_values",
      sql`${t.citedDecisionTypeHint} IN (${sql.join(
        CITATION_DECISION_TYPE_HINT_SQL_VALUES,
        sql.raw(","),
      )})`,
    ),
    p.check(
      "citations_resolution_status_values",
      sql`${t.resolutionStatus} IN (${sql.join(
        CITATION_RESOLUTION_STATUS_SQL_VALUES,
        sql.raw(","),
      )})`,
    ),
    // Installed NOT VALID by the online phase once stray rules are cleared,
    // then validated (`citation-rule-state-repair.ts`).
    p.check(
      CITATION_RULE_REQUIRES_RESOLVED.constraintName,
      sql.raw(CITATION_RULE_REQUIRES_RESOLVED.expression),
    ),
    p.check(
      "citations_resolution_rule_id_values",
      sql`${t.resolutionRuleId} IN (${sql.join(
        CITATION_RESOLUTION_RULE_SQL_VALUES,
        sql.raw(","),
      )})`,
    ),
    // The empty string is not a key, it is the absence of one wearing a
    // value's clothes: two rows that both failed to canonicalize would join
    // each other and draw an edge between unrelated cases. Null already means
    // "no key"; this makes the second spelling unrepresentable rather than
    // merely discouraged.
    p.check("citations_citation_key_non_empty", sql`${t.citationKey} <> ''`),
    p.check(
      "citations_identifier_shape",
      sql`(${t.identifierType} IS NULL) = (${t.normalizedIdentifierValue} IS NULL) AND ${t.normalizedIdentifierValue} <> ''`,
    ),
    p.check(
      "citations_identifier_type_values",
      sql`${t.identifierType} IN (${sql.join(CITABLE_IDENTIFIER_TYPE_SQL_VALUES, sql`, `)})`,
    ),
    // Authority reads precedent only, so the index covers that arm.
    p
      .index("case_law_citations_precedent_cited_idx")
      .on(t.citedDecisionId)
      .where(sql`${t.kind} = 'precedent' AND ${t.citedDecisionId} IS NOT NULL`),
    ...globalCaseLawPolicies(),
    ...publicCaseLawReaderPolicies(),
    ...caseLawAnalysisReaderPolicies(),
    ...corpusSampleReaderPolicies(),
  ],
);

/**
 * Identifiers a decision write stored, waiting for the citation graph to
 * reopen the citations they can answer differently (`citation-arrivals.ts`).
 * The write enqueues them in its own transaction and a drain consumes them in
 * a later one, so an arrival survives anything between the two. The key is
 * already folded by `caseNumberMatchKey`. A queue, not a record: a drained row
 * is deleted.
 */
export const caseLawCitationArrivals = p.pgTable(
  "case_law_citation_arrivals",
  {
    id: p.bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    /**
     * The decision that holds the identifier now; NULL for an identifier its
     * decision gave up or took with it, which nothing holds any more.
     */
    decisionId: safeUuid<"caseLawDecision">("decision_id").references(
      () => caseLawDecisions.id,
      {
        onDelete: "cascade",
      },
    ),
    identifierType: p
      .varchar("identifier_type", { length: 32 })
      .$type<DecisionIdentifierType>()
      .notNull(),
    /** The arriving identifier's value under `caseNumberMatchKey`. */
    matchKey: p
      .varchar("match_key", { length: DECISION_IDENTIFIER_MAX_LENGTH })
      .notNull(),
    /** The arriving decision's country, which decides whose citations it can answer. */
    jurisdiction: p.varchar({ length: 3 }).notNull(),
    /** The arriving decision's date; a citation older than it was never about it. */
    decisionDate: p.date("decision_date"),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
  },
  (t) => [
    p.index("case_law_citation_arrivals_decision_idx").on(t.decisionId),
    ...caseLawIngestionOnlyPolicies(),
  ],
);

/**
 * Decisions whose resolved citations are still being decided again, past the
 * one page the write that changed the decision settled itself. The drain
 * walks each host's citations from `cursorCitationId` in pages and deletes
 * the row with the last one. While a host is listed, readers see none of the
 * citations resolved to it (`citedHostNotQueuedSql`), so a citation never
 * shows a link the decision no longer supports.
 */
export const caseLawCitationHostReopens = p.pgTable(
  "case_law_citation_host_reopens",
  {
    id: p.bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    hostDecisionId: safeUuid<"caseLawDecision">("host_decision_id").notNull(),
    reason: p.text("reason", { enum: CITATION_HOST_REOPEN_REASONS }).notNull(),
    /** The last citation decided again; the drain continues after it. */
    cursorCitationId:
      safeUuid<"caseLawCitation">("cursor_citation_id").notNull(),
    attempts: p.integer("attempts").default(0).notNull(),
    lastFailure: p.text("last_failure", {
      enum: CITATION_HOST_REOPEN_FAILURES,
    }),
    nextAttemptAt: timestamptz("next_attempt_at").defaultNow().notNull(),
    /** When the drain last took a page; hosts rotate by it. */
    lastSteppedAt: timestamptz("last_stepped_at"),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
  },
  (t) => [
    p
      .foreignKey({
        columns: [t.hostDecisionId],
        foreignColumns: [caseLawDecisions.id],
        name: "case_law_citation_host_reopens_host_decision_id_fk",
      })
      .onDelete("cascade"),
    p
      .uniqueIndex("case_law_citation_host_reopens_host_uidx")
      .on(t.hostDecisionId),
    p
      .index("case_law_citation_host_reopens_due_idx")
      .on(t.nextAttemptAt, t.lastSteppedAt),
    p.check(
      "case_law_citation_host_reopens_reason_values",
      sql`${t.reason} IN (${sql.join(
        CITATION_HOST_REOPEN_REASONS.map((reason) => sql`${reason}`),
        sql.raw(","),
      )})`,
    ),
    p.check(
      "case_law_citation_host_reopens_failure_values",
      sql`${t.lastFailure} IS NULL OR ${t.lastFailure} IN (${sql.join(
        CITATION_HOST_REOPEN_FAILURES.map((failure) => sql`${failure}`),
        sql.raw(","),
      )})`,
    ),
    p.check(
      "case_law_citation_host_reopens_attempts_nonnegative",
      sql`${t.attempts} >= 0`,
    ),
    ...caseLawIngestionOnlyPolicies(),
    citationHostReopenOwnerReadPolicy(),
  ],
);

const KEY_REOPEN_PHASES = ["queued", "contest", "revive"] as const;

/** One active scan and at most one waiting successor per folded key and reach. */
export const caseLawCitationKeyReopens = p.pgTable(
  "case_law_citation_key_reopens",
  {
    id: p.bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    matchKey: p.varchar("match_key", { length: 128 }).notNull(),
    jurisdiction: p.varchar({ length: 3 }).notNull(),
    decisionDate: p.date("decision_date"),
    /** Historical court holdings require a dated witness even when the time bound is open. */
    earliestKnownDate: p.date("earliest_known_date"),
    /** The only decision whose changes this event holds; null once several do. Its own links are already decided. */
    soleHolderId: safeUuid<"caseLawDecision">("sole_holder_id"),
    phase: p
      .text("phase", { enum: KEY_REOPEN_PHASES })
      .default("queued")
      .notNull(),
    /** When the scan began; a citation decided since reflects every change it holds. */
    activatedAt: timestamptz("activated_at"),
    holderCountry: p.varchar("holder_country", { length: 3 }),
    holderDate: p.date("holder_date"),
    holderId: safeUuid<"caseLawDecision">("holder_id"),
    cursorCitationId: safeUuid<"caseLawCitation">("cursor_citation_id"),
    claimVersion: p.integer("claim_version").default(0).notNull(),
    attempts: p.integer("attempts").default(0).notNull(),
    lastFailure: p.text("last_failure", {
      enum: CITATION_HOST_REOPEN_FAILURES,
    }),
    nextAttemptAt: timestamptz("next_attempt_at").defaultNow().notNull(),
    lastSteppedAt: timestamptz("last_stepped_at"),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
  },
  (t) => [
    p
      .uniqueIndex("case_law_citation_key_reopens_queued_uidx")
      .on(t.matchKey, t.jurisdiction)
      .where(sql`${t.phase} = 'queued'`),
    p
      .uniqueIndex("case_law_citation_key_reopens_active_uidx")
      .on(t.matchKey, t.jurisdiction)
      .where(sql`${t.phase} <> 'queued'`),
    p.index("case_law_citation_key_reopens_due_idx").on(t.nextAttemptAt, t.id),
    p.index("case_law_citation_key_reopens_age_idx").on(t.createdAt),
    p
      .index("case_law_citation_key_reopens_failed_idx")
      .on(t.id)
      .where(isNotNull(t.lastFailure)),
    p.check(
      "case_law_citation_key_reopens_phase",
      sql`CASE ${t.phase}
        WHEN 'queued' THEN ${t.activatedAt} IS NULL AND ${t.holderId} IS NULL AND ${t.holderCountry} IS NULL
          AND ${t.holderDate} IS NULL AND ${t.cursorCitationId} IS NULL
        WHEN 'contest' THEN ${t.activatedAt} IS NOT NULL AND ${t.holderId} IS NOT NULL AND ${t.holderCountry} IS NOT NULL
        WHEN 'revive' THEN ${t.activatedAt} IS NOT NULL AND ${t.holderId} IS NULL AND ${t.holderCountry} IS NULL
          AND ${t.holderDate} IS NULL AND ${t.cursorCitationId} IS NOT NULL
        ELSE false
      END`,
    ),
    p.check(
      "case_law_citation_key_reopens_failure_values",
      sql`${t.lastFailure} IS NULL OR ${t.lastFailure} IN (${sql.join(
        CITATION_HOST_REOPEN_FAILURES.map((failure) => sql`${failure}`),
        sql.raw(","),
      )})`,
    ),
    p.check(
      "case_law_citation_key_reopens_attempts_nonnegative",
      sql`${t.attempts} >= 0`,
    ),
    ...caseLawIngestionOnlyPolicies(),
  ],
);

export const caseLawProvisionCitations = p.pgTable(
  "case_law_provision_citations",
  {
    id: pUuid<"caseLawProvisionCitation">().primaryKey(),
    decisionId: safeUuid<"caseLawDecision">("decision_id").notNull(),
    jurisdiction: p.varchar("jurisdiction", { length: 3 }).notNull(),
    workIdentifier: p.text("work_identifier").notNull(),
    /** Legacy rollout slots stay non-null until all deployed readers use EU identity columns. */
    workNumber: p.integer("work_number").default(0).notNull(),
    workYear: p.smallint("work_year").default(0).notNull(),
    /** EU act number; null for treaty and Charter work identities. */
    euWorkNumber: p.integer("eu_work_number"),
    /** EU act year; null for treaty and Charter work identities. */
    euWorkYear: p.smallint("eu_work_year"),
    workCollection: p.text("work_collection").notNull(),
    workEli: p.text("work_eli"),
    unit: p.text("unit", { enum: PROVISION_UNITS }).notNull(),
    section: p.integer("section").notNull(),
    sectionSuffix: p.text("section_suffix"),
    subsection: p.text("subsection"),
    letter: p.text("letter"),
    point: p.text("point"),
    sentence: p.text("sentence"),
    openEnded: p.boolean("open_ended").default(false).notNull(),
    anchor: p.text("anchor").notNull(),
    /** The decision-date consolidation is an inferred candidate only. */
    versionValidFrom: p.date("version_valid_from"),
    appliedVersionBasis: p.text("applied_version_basis", {
      enum: APPLIED_VERSION_BASES,
    }),
    appliedVersionDate: p.date("applied_version_date"),
    appliedVersionDateRelation: p.text("applied_version_date_relation", {
      enum: STATED_DATE_RELATIONS,
    }),
    appliedVersionAmendmentWorkIdentifier: p.text(
      "applied_version_amendment_work_identifier",
    ),
    appliedVersionExpressionDate: p.date("applied_version_expression_date"),
    appliedVersionExpressionEli: p.text("applied_version_expression_eli"),
    versionEvidenceStart: p.integer("version_evidence_start"),
    versionEvidenceEnd: p.integer("version_evidence_end"),
    versionEvidenceKind: p.text("version_evidence_kind", {
      enum: VERSION_EVIDENCE_KINDS,
    }),
    /**
     * The citing decision's date, copied at write time. The provision reads
     * walk newest-first by keyset, so the key lives on the row and in its
     * index rather than on the joined decision.
     */
    decisionDate: p.date("decision_date"),
    sentenceText: p.text("sentence_text").notNull(),
    spanStart: p.integer("span_start").notNull(),
    spanEnd: p.integer("span_end").notNull(),
    workSource: p.text("work_source", { enum: PROVISION_WORK_SOURCES }),
    confidence: p
      .numeric("confidence", { precision: 3, scale: 2, mode: "number" })
      .notNull(),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
    /**
     * The exact characters a row links, as UTF-16 offsets into the text of
     * one reader piece (`projectionPieces` in `@stll/legal-ast`). Offsets
     * mean something only under the projection digest the decision's
     * extraction state records. `print_text` and `name_text` repeat the
     * expected characters so a reader can refuse a span that no longer
     * slices to them.
     */
    spanRole: p.text("span_role", { enum: PROVISION_SPAN_ROLES }),
    printPieceId: p.varchar("print_piece_id", { length: 64 }),
    printStart: p.integer("print_start"),
    printEnd: p.integer("print_end"),
    printText: p.varchar("print_text", { length: 128 }),
    /** The act's name as printed, when the chain names it in the text. */
    namePieceId: p.varchar("name_piece_id", { length: 64 }),
    nameStart: p.integer("name_start"),
    nameEnd: p.integer("name_end"),
    nameText: p.varchar("name_text", { length: 256 }),
    selection: p.text("selection", { enum: PROVISION_SELECTIONS }),
    printedWorkIdentifier: p.text("printed_work_identifier"),
    targetDocumentId: safeUuid<"legislationDocument">("target_document_id"),
    targetStatus: p.text("target_status", {
      enum: PROVISION_TARGET_STATUSES,
    }),
  },
  (t) => [
    p
      .foreignKey({
        name: "case_law_provision_citations_decision_fk",
        columns: [t.decisionId],
        foreignColumns: [caseLawDecisions.id],
      })
      .onDelete("cascade"),
    p
      .uniqueIndex("case_law_provision_citations_decision_span_idx")
      .on(t.decisionId, t.spanStart, t.anchor),
    p
      .index("case_law_provision_citations_work_idx")
      .on(
        t.jurisdiction,
        t.workIdentifier,
        sql`(coalesce(${t.decisionDate}, '0001-01-01'::date)) DESC`,
        t.decisionId.desc(),
        t.spanStart.desc(),
        t.anchor.desc(),
      ),
    // One provision with every subdivision under it, for either work key.
    // The anchor compares byte-wise so a subtree is one contiguous range
    // (`provisionAnchorSubtreeSql`); under the database collation `par_510`
    // sorts between `par_51` and `par_51-odst_1`. The trailing date,
    // decision and span make the range index-only for the cited-by page,
    // which groups a subtree per decision, with the offset of its earliest
    // mention, before it reads any decision.
    p
      .index("case_law_provision_citations_work_citing_idx")
      .on(
        t.jurisdiction,
        t.workIdentifier,
        sql`${t.anchor} COLLATE "C"`,
        t.decisionDate,
        t.decisionId,
        t.spanStart,
      ),
    // Candidate membership starts with a decision and then seeks only the
    // requested work's anchor subtree. Unrelated links from the same decision
    // never enter the range.
    p
      .index("case_law_provision_citations_decision_work_subtree_idx")
      .on(
        t.decisionId,
        t.jurisdiction,
        t.workIdentifier,
        sql`${t.anchor} COLLATE "C"`,
        t.spanStart,
      ),
    p
      .index("case_law_provision_citations_eli_citing_idx")
      .on(
        t.jurisdiction,
        t.workEli,
        sql`${t.anchor} COLLATE "C"`,
        t.decisionDate,
        t.decisionId,
        t.spanStart,
      )
      .where(isNotNull(t.workEli)),
    p.check(
      "provision_citations_work_number_shape",
      sql`CASE WHEN ${t.jurisdiction} = 'EU' AND ${t.workIdentifier} IN (${sql.join(EU_PRIMARY_WORK_CELEX_SQL_VALUES, sql.raw(","))})
        THEN ${t.euWorkNumber} IS NULL AND ${t.euWorkYear} IS NULL
        WHEN ${t.jurisdiction} = 'EU' THEN ${t.euWorkNumber} IS NOT NULL AND ${t.euWorkYear} IS NOT NULL
        ELSE ${t.euWorkNumber} IS NULL AND ${t.euWorkYear} IS NULL AND ${t.workNumber} > 0 AND ${t.workYear} > 0 END`,
    ),
    p.check(
      "provision_citations_eu_work_identity",
      sql`${t.jurisdiction} <> 'EU' OR (
        ${t.workCollection} = 'EUR-Lex' AND ${t.workEli} IS NOT NULL
        AND (${t.workIdentifier} IN (${sql.join(EU_PRIMARY_WORK_CELEX_SQL_VALUES, sql.raw(","))})
          OR ${t.workIdentifier} ~ '^3[0-9]{4}[LR][0-9]{4}$'))`,
    ),
    p.check(
      "provision_citations_unit_values",
      sql`${t.unit} IN (${sql.join(PROVISION_UNIT_SQL_VALUES, sql.raw(","))})`,
    ),
    p.check(
      "provision_citations_work_source_values",
      sql`${t.workSource} IS NULL OR ${t.workSource} IN (${sql.join(
        PROVISION_WORK_SOURCE_SQL_VALUES,
        sql.raw(","),
      )})`,
    ),
    p.check(
      "provision_citations_applied_version_shape",
      sql`CASE
        WHEN ${t.appliedVersionBasis} IS NULL OR ${t.appliedVersionBasis} = 'not_stated'
          THEN num_nonnulls(${t.appliedVersionDate}, ${t.appliedVersionDateRelation}, ${t.appliedVersionAmendmentWorkIdentifier}, ${t.appliedVersionExpressionDate}, ${t.appliedVersionExpressionEli}, ${t.versionEvidenceStart}, ${t.versionEvidenceEnd}, ${t.versionEvidenceKind}) = 0
        WHEN ${t.appliedVersionBasis} IN (${sql.join(
          APPLIED_VERSION_BASES.filter((basis) => basis !== "not_stated").map(
            (basis) => sql.raw(`'${basis}'`),
          ),
          sql.raw(","),
        )}) THEN
          num_nulls(${t.versionEvidenceStart}, ${t.versionEvidenceEnd}, ${t.versionEvidenceKind}) = 0
          AND ${t.versionEvidenceStart} >= 0 AND ${t.versionEvidenceEnd} > ${t.versionEvidenceStart}
          AND (${t.appliedVersionExpressionDate} IS NULL) = (${t.appliedVersionExpressionEli} IS NULL)
          AND (${t.appliedVersionExpressionEli} IS NULL OR length(${t.appliedVersionExpressionEli}) > 0)
          AND CASE WHEN ${t.appliedVersionBasis} = 'stated_date' THEN
            ${t.appliedVersionDate} IS NOT NULL
            AND ${t.appliedVersionDateRelation} IS NOT NULL
            AND ${t.appliedVersionDateRelation} IN (${sql.join(
              STATED_DATE_RELATIONS.map((relation) => sql.raw(`'${relation}'`)),
              sql.raw(","),
            )})
            AND ${t.appliedVersionAmendmentWorkIdentifier} IS NULL
            AND ${t.versionEvidenceKind} = 'stated_date'
          ELSE
            ${t.appliedVersionDate} IS NULL AND ${t.appliedVersionDateRelation} IS NULL
            AND ${t.appliedVersionAmendmentWorkIdentifier} IS NOT NULL
            AND length(${t.appliedVersionAmendmentWorkIdentifier}) > 0
            AND ${t.versionEvidenceKind} = 'stated_version'
          END
        ELSE false END`,
    ),
    p.check(
      "provision_citations_span_order",
      sql`${t.spanEnd} > ${t.spanStart}`,
    ),
    p.check(
      "provision_citations_confidence_range",
      sql`${t.confidence} > 0 AND ${t.confidence} <= 1`,
    ),
    // Added NOT VALID in production: every existing row satisfies them,
    // since the columns they read start NULL.
    p.check(
      "provision_citations_span_role_values",
      sql`${t.spanRole} IS NULL OR ${t.spanRole} IN (${sql.join(PROVISION_SPAN_ROLE_SQL_VALUES, sql.raw(","))})`,
    ),
    p.check(
      "provision_citations_selection_values",
      sql`${t.selection} IS NULL OR ${t.selection} IN (${sql.join(PROVISION_SELECTION_SQL_VALUES, sql.raw(","))})`,
    ),
    p.check(
      "provision_citations_misprint_correction_shape",
      sql`CASE WHEN ${t.selection} = 'misprint-correction' THEN ${t.printedWorkIdentifier} IS NOT NULL AND ${t.printedWorkIdentifier} <> ${t.workIdentifier} ELSE ${t.printedWorkIdentifier} IS NULL END`,
    ),
    p.check(
      "provision_citations_target_status_values",
      sql`${t.targetStatus} IS NULL OR ${t.targetStatus} IN (${sql.join(PROVISION_TARGET_STATUS_SQL_VALUES, sql.raw(","))})`,
    ),
    // A printed row names its whole segment; any other row names none.
    p.check(
      "provision_citations_print_segment_shape",
      sql`CASE WHEN ${t.spanRole} = 'printed' THEN num_nulls(${t.printPieceId}, ${t.printStart}, ${t.printEnd}, ${t.printText}) = 0 AND ${t.printStart} >= 0 AND ${t.printEnd} > ${t.printStart} ELSE num_nonnulls(${t.printPieceId}, ${t.printStart}, ${t.printEnd}, ${t.printText}) = 0 END`,
    ),
    p.check(
      "provision_citations_name_segment_shape",
      sql`num_nonnulls(${t.namePieceId}, ${t.nameStart}, ${t.nameEnd}, ${t.nameText}) = 0 OR (num_nulls(${t.namePieceId}, ${t.nameStart}, ${t.nameEnd}, ${t.nameText}) = 0 AND ${t.nameStart} >= 0 AND ${t.nameEnd} > ${t.nameStart})`,
    ),
    ...globalCaseLawPolicies(),
    ...publicCaseLawReaderPolicies(),
  ],
);

/**
 * One distinct citing decision per statute target. The provision writer
 * projects this from its canonical citation rows; the composite key makes a
 * second mention of the same target in one judgment physically irrelevant.
 * An empty anchor is reserved for the whole-work target.
 */
export const caseLawStatuteCitationMemberships = p.pgTable(
  "case_law_statute_citation_memberships",
  {
    decisionId: safeUuid<"caseLawDecision">("decision_id").notNull(),
    sourceId: safeUuid<"caseLawSource">("source_id").notNull(),
    jurisdiction: p.varchar({ length: 3 }).notNull(),
    workEli: p.varchar("work_eli", { length: 512 }).notNull(),
    targetType: p
      .text("target_type", { enum: STATUTE_CITATION_TARGET_TYPES })
      .notNull(),
    anchor: p.varchar({ length: 256 }).notNull(),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
  },
  (t) => [
    p
      .foreignKey({
        name: "case_law_statute_memberships_decision_fk",
        columns: [t.decisionId],
        foreignColumns: [caseLawDecisions.id],
      })
      .onDelete("cascade"),
    p.foreignKey({
      name: "case_law_statute_memberships_source_fk",
      columns: [t.sourceId],
      foreignColumns: [caseLawSources.id],
    }),
    p.primaryKey({
      name: "case_law_statute_citation_memberships_pkey",
      columns: [
        t.decisionId,
        t.jurisdiction,
        t.workEli,
        t.targetType,
        t.anchor,
      ],
    }),
    p.check(
      "case_law_statute_citation_memberships_target_type_values",
      sql`${t.targetType} IN (${sql.join(STATUTE_CITATION_TARGET_TYPE_SQL_VALUES, sql.raw(","))})`,
    ),
    p.check(
      "case_law_statute_citation_memberships_target_shape",
      sql`(${t.targetType} = 'work' AND ${t.anchor} = '') OR (${t.targetType} = 'provision' AND ${t.anchor} <> '')`,
    ),
    ...caseLawIngestionOnlyPolicies(),
  ],
);

/** Exact distinct-decision totals maintained from the membership table. */
export const caseLawStatuteCitationCounts = p.pgTable(
  "case_law_statute_citation_counts",
  {
    sourceId: safeUuid<"caseLawSource">("source_id").notNull(),
    jurisdiction: p.varchar({ length: 3 }).notNull(),
    workEli: p.varchar("work_eli", { length: 512 }).notNull(),
    targetType: p
      .text("target_type", { enum: STATUTE_CITATION_TARGET_TYPES })
      .notNull(),
    anchor: p.varchar({ length: 256 }).notNull(),
    decisionCount: p.integer("decision_count").notNull(),
    updatedAt: timestamptz("updated_at").defaultNow().notNull(),
  },
  (t) => [
    p.foreignKey({
      name: "case_law_statute_counts_source_fk",
      columns: [t.sourceId],
      foreignColumns: [caseLawSources.id],
    }),
    p.primaryKey({
      name: "case_law_statute_citation_counts_pkey",
      columns: [t.jurisdiction, t.workEli, t.targetType, t.anchor, t.sourceId],
    }),
    p.index("case_law_statute_citation_counts_source_idx").on(t.sourceId),
    p.check(
      "case_law_statute_citation_counts_target_type_values",
      sql`${t.targetType} IN (${sql.join(STATUTE_CITATION_TARGET_TYPE_SQL_VALUES, sql.raw(","))})`,
    ),
    p.check(
      "case_law_statute_citation_counts_target_shape",
      sql`(${t.targetType} = 'work' AND ${t.anchor} = '') OR (${t.targetType} = 'provision' AND ${t.anchor} <> '')`,
    ),
    p.check(
      "case_law_statute_citation_counts_positive",
      sql`${t.decisionCount} > 0`,
    ),
    ...globalCaseLawPolicies(),
    p.pgPolicy("public_law_reader_access", {
      for: "select",
      to: stellaPublicLawReader,
      using: sql`EXISTS (
        SELECT 1
        FROM ${caseLawSources} AS citation_count_source
        WHERE citation_count_source.id = ${t.sourceId}
          AND ${redistributableCaseLawSourceFor(sql`citation_count_source.descriptor`)}
      )`,
    }),
  ],
);

/**
 * Completeness of the initial corpus pass. Until it is ready, absence from
 * the rollup is unknown rather than an exact zero and public reads hide it.
 */
export const caseLawStatuteCitationCountState = p.pgTable(
  "case_law_statute_citation_count_state",
  {
    key: p.varchar({ length: 32 }).primaryKey(),
    status: p
      .text({ enum: STATUTE_CITATION_COUNT_STATUSES })
      .notNull()
      .default(STATUTE_CITATION_COUNT_STATUS.BUILDING),
    cursorDecisionId: safeUuid<"caseLawDecision">("cursor_decision_id"),
    updatedAt: timestamptz("updated_at").defaultNow().notNull(),
  },
  (t) => [
    p.check(
      "case_law_statute_citation_count_state_key",
      sql`${t.key} = ${STATUTE_CITATION_COUNT_STATE_KEY}`,
    ),
    p.check(
      "case_law_statute_citation_count_state_status_values",
      sql`${t.status} IN (${sql.join(STATUTE_CITATION_COUNT_STATUS_SQL_VALUES, sql.raw(","))})`,
    ),
    ...globalCaseLawPolicies(),
    ...publicLawReaderPolicies(),
  ],
);

/**
 * The public case-law sitemap index, one row per shard it lists. Replaced
 * whole by a background refresh, so a public read lists the shards without
 * counting the corpus. `year`/`month` are the shard's path segments
 * (`undated`/`00` for decisions without a date) and `bucket` is `all` for an
 * unsplit month or the four-digit position of one range of a split one. A
 * range is one contiguous key range of the decisions' date index, so serving
 * it reads its own decisions and nothing else of the month.
 *
 * Row security is forced (migration `20260927230000_case_law_sitemap_shards`)
 * so the owner-run refresh needs a policy; table privileges decide access.
 */
const removalSnapshotPolicies = () => [
  p.pgPolicy("case_law_removal_ingestion_select", {
    for: "select",
    to: "stella_ingestion",
    using: sql`true`,
  }),
  p.pgPolicy("case_law_removal_ingestion_delete", {
    for: "delete",
    to: "stella_ingestion",
    using: sql`true`,
  }),
];

/** Persistent country epochs fence counts staged after a corpus removal. */
export const caseLawSitemapCountryGenerations = p.pgTable(
  "case_law_sitemap_country_generations",
  {
    country: p.varchar({ length: 3 }).primaryKey(),
    generation: p.bigint({ mode: "bigint" }).default(0n).notNull(),
  },
  () => [
    p.pgPolicy("case_law_sitemap_generation_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_sitemap_country_generations'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_sitemap_country_generations'::regclass)`,
    }),
    ...caseLawIngestionOnlyPolicies(),
  ],
);

export const caseLawSitemapShards = p.pgTable(
  "case_law_sitemap_shards",
  {
    country: p.varchar({ length: 3 }).notNull(),
    year: p.varchar({ length: 7 }).notNull(),
    month: p.varchar({ length: 2 }).notNull(),
    bucket: p.varchar({ length: 4 }).notNull(),
    total: p.integer().notNull(),
    lastModifiedAt: timestamptz("last_modified_at").notNull(),
    /**
     * Where a split month's range starts, inclusive, on the key of
     * `case_law_decisions_country_date_published_idx` (the decision date,
     * `-infinity` when undated, then the id); null from the month's start.
     */
    rangeStartDate: p.date("range_start_date"),
    rangeStartId: p.uuid("range_start_id"),
    /** Where the range ends, exclusive, on the same key; null to the month's end. */
    rangeEndDate: p.date("range_end_date"),
    rangeEndId: p.uuid("range_end_id"),
  },
  (t) => [
    p.primaryKey({
      name: "case_law_sitemap_shards_pkey",
      columns: [t.country, t.year, t.month, t.bucket],
    }),
    p.check("case_law_sitemap_shards_total_positive", sql`${t.total} > 0`),
    ...removalSnapshotPolicies(),
    p.pgPolicy("case_law_sitemap_shard_owner_access", {
      for: "all",
      to: "public",
      using: sql`true`,
      withCheck: sql`true`,
    }),
    ...publicLawReaderPolicies(),
  ],
);

/**
 * One public case-law sitemap file, rendered ahead of its request by a
 * scheduled renderer (`lib/case-law/sitemap-shard-files.ts`), so serving a
 * file reads one row instead of its decisions. Keyed like
 * `case_law_sitemap_shards` but with no foreign key to it: a fold raises a
 * shard row in place, and a file outlives that to be compared with the
 * row; a recount deletes its month's files with the rows. The file carries
 * the shard state it was rendered for; the shard read serves it only while
 * that is the row's state in a format this build may serve, and the renderer
 * renders it again unless it is this build's. Row security is forced (migration
 * `20261211200107_case_law_sitemap_shard_files`) like the shards'.
 */
export const caseLawSitemapShardFiles = p.pgTable(
  "case_law_sitemap_shard_files",
  {
    country: p.varchar({ length: 3 }).notNull(),
    year: p.varchar({ length: 7 }).notNull(),
    month: p.varchar({ length: 2 }).notNull(),
    bucket: p.varchar({ length: 4 }).notNull(),
    /** The listed size of the shard the file was rendered for. */
    total: p.integer().notNull(),
    /** The shard's last modification the file was rendered for. */
    lastModifiedAt: timestamptz("last_modified_at").notNull(),
    /** The rendered range's start as the shard row named it; null from the month's start. */
    rangeStartDate: p.date("range_start_date"),
    rangeStartId: p.uuid("range_start_id"),
    /** The rendered range's end as the shard row named it; null to the month's end. */
    rangeEndDate: p.date("range_end_date"),
    rangeEndId: p.uuid("range_end_id"),
    /** Which build's encoding of the shard read's answer `body` holds; see `SITEMAP_SHARD_BUILDS`. */
    bodyFormat: p.varchar("body_format", { length: 32 }).notNull(),
    /** The shard read's answer as gzip-compressed JSON. */
    body: bytea("body").notNull(),
    /** When the renderer read the decisions the body lists. */
    renderedAt: timestamptz("rendered_at").notNull(),
  },
  (t) => [
    p.primaryKey({
      name: "case_law_sitemap_shard_files_pkey",
      columns: [t.country, t.year, t.month, t.bucket],
    }),
    p.check("case_law_sitemap_shard_files_total_positive", sql`${t.total} > 0`),
    ...removalSnapshotPolicies(),
    p.pgPolicy("case_law_sitemap_shard_file_owner_access", {
      for: "all",
      to: "public",
      using: sql`true`,
      withCheck: sql`true`,
    }),
    ...publicLawReaderPolicies(),
  ],
);

/**
 * The sitemap months a write touched, appended by triggers (migration
 * `20261029140900_case_law_sitemap_changes`): the month a decision left and
 * the month it entered. A month of `*` asks for a whole country, and a
 * country of `*` for every country (a source's redistribution changed). The
 * refresh persists a recount's snapshot xmin and retires older transactions
 * in bounded batches, so a row is consumed only by a count that includes it.
 * One row per month per transaction, so a bulk write logs each month
 * once. A queue, not a watermark: ids order nothing.
 */
export const caseLawSitemapChanges = p.pgTable(
  "case_law_sitemap_changes",
  {
    id: p
      .bigint({ mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity({ name: "case_law_sitemap_changes_id_seq" }),
    country: p.text().notNull(),
    year: p.text().notNull(),
    month: p.text().notNull(),
    xact: xid8()
      .notNull()
      .default(sql`pg_current_xact_id()`),
  },
  (t) => [
    p
      .unique("case_law_sitemap_changes_month_xact_key")
      .on(t.country, t.year, t.month, t.xact),
    p.pgPolicy("case_law_sitemap_change_owner_access", {
      for: "all",
      to: "public",
      using: sql`true`,
      withCheck: sql`true`,
    }),
    // The shard read probes the month key, so a file of a month whose change
    // no recount has followed yet is not served.
    ...publicLawReaderPolicies(),
  ],
);

/**
 * Decisions whose newer `updated_at` is the only sitemap-relevant change of a
 * write, appended by an owner-run trigger (migration
 * `20261115100000_case_law_sitemap_touches`). Such a write keeps every
 * decision in its shard, so a fold raises the shard's last modification
 * instead of recounting the month. One row per decision until its fold; a
 * queue, not a watermark.
 */
export const caseLawSitemapTouches = p.pgTable(
  "case_law_sitemap_touches",
  {
    id: p.bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    decisionId: safeUuid<"caseLawDecision">("decision_id").notNull(),
  },
  (t) => [
    p.unique("case_law_sitemap_touches_decision_key").on(t.decisionId),
    p.pgPolicy("case_law_sitemap_touch_owner_access", {
      for: "all",
      to: "public",
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
);

/**
 * One country's month counts, staged by the sitemap refresh until every
 * public country is counted and `case_law_sitemap_shards` is replaced whole.
 */
export const caseLawSitemapShardCounts = p.pgTable(
  "case_law_sitemap_shard_counts",
  {
    country: p.varchar({ length: 3 }).primaryKey(),
    months: jsonb().notNull(),
    pages: p.integer().notNull(),
    countedAt: timestamptz("counted_at").notNull(),
  },
  (t) => [
    p.check(
      "case_law_sitemap_shard_counts_pages_positive",
      sql`${t.pages} > 0`,
    ),
    ...removalSnapshotPolicies(),
    p.pgPolicy("case_law_sitemap_shard_count_owner_access", {
      for: "all",
      to: "public",
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
);

/** Provider-independent decision populations, maintained in the decision transaction. */
export const CASE_LAW_POPULATION_KINDS = [
  "country",
  "court",
  "year",
  "coverage-year",
  "pending-text",
] as const;

const caseLawPopulationCountColumns = () => ({
  kind: p.text({ enum: CASE_LAW_POPULATION_KINDS }).notNull(),
  country: p.varchar({ length: 3 }).notNull(),
  sourceId: safeUuid<"caseLawSource">("source_id").notNull(),
  value: p.varchar({ length: 512 }).notNull(),
  total: p.integer().notNull(),
});

export const caseLawPopulationCounts = p.pgTable(
  "case_law_population_counts",
  caseLawPopulationCountColumns(),
  (t) => [
    p.primaryKey({
      name: "case_law_population_counts_pkey",
      columns: [t.kind, t.country, t.sourceId, t.value],
    }),
    p.check("case_law_population_counts_total_positive", sql`${t.total} > 0`),
    p.check(
      "case_law_population_counts_kind_valid",
      sql`${t.kind} IN (${sql.join(
        CASE_LAW_POPULATION_KINDS.map((kind) => sql`${kind}`),
        sql`, `,
      )})`,
    ),
    p
      .index("case_law_population_counts_source_kind_idx")
      .on(t.sourceId, t.kind, t.value, t.total),
    p.pgPolicy("case_law_population_count_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_population_counts'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_population_counts'::regclass)`,
    }),
    p.pgPolicy("public_law_reader_access", {
      for: "select",
      to: stellaPublicLawReader,
      using: sql`EXISTS (SELECT 1 FROM ${caseLawSources} AS population_source WHERE population_source.id = ${t.sourceId} AND ${redistributableCaseLawSourceFor(sql`population_source.descriptor`)})`,
    }),
  ],
);

/** Append-only signed bucket changes; ingestion never locks the shared counters. */
export const caseLawPopulationDeltas = p.pgTable(
  "case_law_population_deltas",
  {
    id: p.bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    kind: p.text({ enum: CASE_LAW_POPULATION_KINDS }).notNull(),
    country: p.varchar({ length: 3 }).notNull(),
    sourceId: safeUuid<"caseLawSource">("source_id").notNull(),
    value: p.varchar({ length: 512 }).notNull(),
    delta: p.integer().notNull(),
  },
  (t) => [
    p.check("case_law_population_deltas_nonzero", sql`${t.delta} <> 0`),
    p.check(
      "case_law_population_deltas_kind_valid",
      sql`${t.kind} IN (${sql.join(
        CASE_LAW_POPULATION_KINDS.map((kind) => sql`${kind}`),
        sql`, `,
      )})`,
    ),
    p
      .index("case_law_population_deltas_source_kind_idx")
      .on(t.sourceId, t.kind, t.value),
    p.pgPolicy("case_law_population_delta_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_population_deltas'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_population_deltas'::regclass)`,
    }),
    p.pgPolicy("public_law_reader_access", {
      for: "select",
      to: stellaPublicLawReader,
      using: sql`EXISTS (SELECT 1 FROM ${caseLawSources} AS population_source WHERE population_source.id = ${t.sourceId} AND ${redistributableCaseLawSourceFor(sql`population_source.descriptor`)})`,
    }),
  ],
);

/** Migration-owned invoker view: bounded pending deltas plus folded counts. */
export const caseLawPopulationCountsLive = p
  .pgView("case_law_population_counts_live", caseLawPopulationCountColumns())
  .existing();

const CASE_LAW_POPULATION_PUBLICATIONS = ["published", "unpublished"] as const;

/** Row-local replay checkpoint; a seed and a concurrent write cannot count a decision twice. */
export const caseLawPopulationProjections = p.pgTable(
  "case_law_population_projections",
  {
    decisionId: safeUuid<"caseLawDecision">("decision_id").primaryKey(),
    sourceId: safeUuid<"caseLawSource">("source_id").notNull(),
    country: p.varchar({ length: 3 }).notNull(),
    buckets: jsonb().notNull(),
    court: p.varchar({ length: 512 }).notNull(),
    createdAt: timestamptz("created_at").notNull(),
    updatedAt: timestamptz("updated_at").notNull(),
    publication: p.text({ enum: CASE_LAW_POPULATION_PUBLICATIONS }).notNull(),
  },
  (t) => [
    p.check(
      "case_law_population_projection_publication_valid",
      sql`${t.publication} IN (${sql.join(
        CASE_LAW_POPULATION_PUBLICATIONS.map(
          (publication) => sql`${publication}`,
        ),
        sql`, `,
      )})`,
    ),
    p
      .index("case_law_population_projection_activity_idx")
      .on(t.country, t.court, t.updatedAt.desc(), t.sourceId, t.createdAt)
      .where(sql`${t.publication} = 'published'`),
    // A court's arrivals as a `created_at` range: a reparse rewrites
    // `updated_at` across the court, so the activity index cannot bound them.
    p
      .index("case_law_population_projection_arrivals_idx")
      .on(t.country, t.court, t.createdAt, t.sourceId)
      .where(sql`${t.publication} = 'published'`),
    p.pgPolicy("public_law_reader_access", {
      for: "select",
      to: stellaPublicLawReader,
      using: sql`${t.publication} = 'published' AND EXISTS (SELECT 1 FROM ${caseLawSources} AS population_source WHERE population_source.id = ${t.sourceId} AND ${redistributableCaseLawSourceFor(sql`population_source.descriptor`)})`,
    }),
    p.pgPolicy("case_law_population_projection_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_population_projections'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_population_projections'::regclass)`,
    }),
  ],
);

const CASE_LAW_POPULATION_SEED_PHASES = ["scan", "fold", "complete"] as const;

/** Durable strict-lower seed cursor, completed only after the bounded traversal ends. */
export const caseLawPopulationSeedState = p.pgTable(
  "case_law_population_seed_state",
  {
    slot: p.integer().primaryKey(),
    cursor: safeUuid<"caseLawDecision">("cursor"),
    sourceId: safeUuid<"caseLawSource">("source_id"),
    foldGeneration: p.integer("fold_generation").notNull().default(0),
    foldedAt: timestamptz("folded_at"),
    phase: p
      .text({ enum: CASE_LAW_POPULATION_SEED_PHASES })
      .notNull()
      .default("scan"),
  },
  (t) => [
    p.check("case_law_population_seed_singleton", sql`${t.slot} = 0`),
    p.check(
      "case_law_population_seed_phase_valid",
      sql`${t.phase} IN (${sql.join(
        CASE_LAW_POPULATION_SEED_PHASES.map((phase) => sql`${phase}`),
        sql`, `,
      )})`,
    ),
    p.pgPolicy("case_law_population_seed_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_population_seed_state'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_population_seed_state'::regclass)`,
    }),
  ],
);

/** A calendar row's granularity: a year, a month, a day, or the undated. */
export const CASE_LAW_CALENDAR_GRANULARITIES = [
  "year",
  "month",
  "day",
  "undated",
] as const;

const caseLawCalendarCountColumns = () => ({
  country: p.varchar({ length: 3 }).notNull(),
  court: p.varchar({ length: 512 }).notNull(),
  granularity: p.text({ enum: CASE_LAW_CALENDAR_GRANULARITIES }).notNull(),
  /** First day of the year, month or day, or `-infinity` for the undated. */
  period: p.date().notNull(),
  sourceId: safeUuid<"caseLawSource">("source_id").notNull(),
  total: p.integer().notNull(),
});

const calendarGranularityCheck = (column: SQLWrapper) =>
  sql`${column} IN (${sql.join(
    CASE_LAW_CALENDAR_GRANULARITIES.map((granularity) => sql`${granularity}`),
    sql`, `,
  )})`;

/** A court's published decisions per period and source, folded from deltas. */
export const caseLawCalendarCounts = p.pgTable(
  "case_law_calendar_counts",
  caseLawCalendarCountColumns(),
  (t) => [
    p.primaryKey({
      name: "case_law_calendar_counts_pkey",
      columns: [t.country, t.court, t.granularity, t.period, t.sourceId],
    }),
    p.check("case_law_calendar_counts_total_positive", sql`${t.total} > 0`),
    p.check(
      "case_law_calendar_counts_granularity_valid",
      calendarGranularityCheck(t.granularity),
    ),
    p.pgPolicy("case_law_calendar_count_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_calendar_counts'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_calendar_counts'::regclass)`,
    }),
    p.pgPolicy("public_law_reader_access", {
      for: "select",
      to: stellaPublicLawReader,
      using: sql`EXISTS (SELECT 1 FROM ${caseLawSources} AS calendar_source WHERE calendar_source.id = ${t.sourceId} AND ${redistributableCaseLawSourceFor(sql`calendar_source.descriptor`)})`,
    }),
  ],
);

/** Append-only signed calendar changes; writers never lock a counter. */
export const caseLawCalendarDeltas = p.pgTable(
  "case_law_calendar_deltas",
  {
    id: p.bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    country: p.varchar({ length: 3 }).notNull(),
    court: p.varchar({ length: 512 }).notNull(),
    granularity: p.text({ enum: CASE_LAW_CALENDAR_GRANULARITIES }).notNull(),
    period: p.date().notNull(),
    sourceId: safeUuid<"caseLawSource">("source_id").notNull(),
    delta: p.integer().notNull(),
  },
  (t) => [
    p.check("case_law_calendar_deltas_nonzero", sql`${t.delta} <> 0`),
    p.check(
      "case_law_calendar_deltas_granularity_valid",
      calendarGranularityCheck(t.granularity),
    ),
    p.pgPolicy("case_law_calendar_delta_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_calendar_deltas'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_calendar_deltas'::regclass)`,
    }),
    p.pgPolicy("public_law_reader_access", {
      for: "select",
      to: stellaPublicLawReader,
      using: sql`EXISTS (SELECT 1 FROM ${caseLawSources} AS calendar_source WHERE calendar_source.id = ${t.sourceId} AND ${redistributableCaseLawSourceFor(sql`calendar_source.descriptor`)})`,
    }),
  ],
);

/** Migration-owned invoker view: folded calendar counts plus the pending queue. */
export const caseLawCalendarCountsLive = p
  .pgView("case_law_calendar_counts_live", caseLawCalendarCountColumns())
  .existing();

/** The decisions the calendar counts, one row each while published. */
export const caseLawCalendarProjections = p.pgTable(
  "case_law_calendar_projections",
  {
    decisionId: safeUuid<"caseLawDecision">("decision_id").primaryKey(),
    sourceId: safeUuid<"caseLawSource">("source_id").notNull(),
    country: p.varchar({ length: 3 }).notNull(),
    court: p.varchar({ length: 512 }).notNull(),
    /** Null for an undated decision. */
    decisionDate: p.date("decision_date"),
  },
  () => [
    p.pgPolicy("case_law_calendar_projection_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_calendar_projections'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_calendar_projections'::regclass)`,
    }),
  ],
);

/** Durable calendar backfill cursor, completed only after its traversal ends. */
export const caseLawCalendarSeedState = p.pgTable(
  "case_law_calendar_seed_state",
  {
    slot: p.integer().primaryKey(),
    cursor: safeUuid<"caseLawDecision">("cursor"),
    sourceId: safeUuid<"caseLawSource">("source_id"),
    foldedAt: timestamptz("folded_at"),
    /** Every queue identity up to this is folded or was never committed. */
    foldedThrough: p
      .bigint("folded_through", { mode: "number" })
      .notNull()
      .default(0),
    /** The highest queue identity handed out at the fold's last look. */
    unsettledUpto: p.bigint("unsettled_upto", { mode: "number" }),
    /** The first transaction id not yet started at the fold's last look. */
    unsettledUntil: p.bigint("unsettled_until", { mode: "number" }),
    phase: p
      .text({ enum: CASE_LAW_POPULATION_SEED_PHASES })
      .notNull()
      .default("scan"),
  },
  (t) => [
    p.check("case_law_calendar_seed_singleton", sql`${t.slot} = 0`),
    p.check(
      "case_law_calendar_seed_phase_valid",
      sql`${t.phase} IN (${sql.join(
        CASE_LAW_POPULATION_SEED_PHASES.map((phase) => sql`${phase}`),
        sql`, `,
      )})`,
    ),
    // Only the scan holds a position; it clears both before it moves on.
    p.check(
      "case_law_calendar_seed_position_in_scan",
      sql`${t.phase} = 'scan' OR (${t.sourceId} IS NULL AND ${t.cursor} IS NULL)`,
    ),
    p.pgPolicy("case_law_calendar_seed_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_calendar_seed_state'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_calendar_seed_state'::regclass)`,
    }),
  ],
);

export const CASE_LAW_BROWSE_FACET_KINDS = [
  "country",
  "court",
  "year",
] as const;
const CASE_LAW_BROWSE_FACET_KIND_SQL_VALUES = CASE_LAW_BROWSE_FACET_KINDS.map(
  (kind) => sql`${kind}`,
);

/** Per-source browse counts, so source redistribution is checked at read time. */
export const caseLawBrowseFacetCounts = p.pgTable(
  "case_law_browse_facet_counts",
  {
    kind: p.text({ enum: CASE_LAW_BROWSE_FACET_KINDS }).notNull(),
    country: p.varchar({ length: 3 }).notNull(),
    sourceId: safeUuid<"caseLawSource">("source_id")
      .notNull()
      .references(() => caseLawSources.id, { onDelete: "cascade" }),
    value: p.varchar({ length: 512 }).notNull(),
    total: p.integer().notNull(),
  },
  (t) => [
    p.primaryKey({
      name: "case_law_browse_facet_counts_pkey",
      columns: [t.kind, t.country, t.sourceId, t.value],
    }),
    p.check("case_law_browse_facet_counts_total_positive", sql`${t.total} > 0`),
    p.check(
      "case_law_browse_facet_counts_kind_valid",
      sql`${t.kind} IN (${sql.join(CASE_LAW_BROWSE_FACET_KIND_SQL_VALUES, sql`, `)})`,
    ),
    // Trailing keys keep each source's court buckets available to index-only reads.
    p
      .index("case_law_browse_facet_counts_source_kind_idx")
      .on(t.sourceId, t.kind, t.value, t.total),
    ...removalSnapshotPolicies(),
    p.pgPolicy("case_law_browse_facet_count_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_browse_facet_counts'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_browse_facet_counts'::regclass)`,
    }),
    p.pgPolicy("public_law_reader_access", {
      for: "select",
      to: stellaPublicLawReader,
      using: sql`EXISTS (
        SELECT 1
        FROM ${caseLawSources} AS browse_facet_source
        WHERE browse_facet_source.id = ${t.sourceId}
          AND ${redistributableCaseLawSourceFor(sql`browse_facet_source.descriptor`)}
      )`,
    }),
  ],
);

/**
 * What became public for each source in the seven days before `counted_at`,
 * replaced as one snapshot by the scheduler so the coverage page never counts
 * a week of arrivals on the request path.
 */
export const caseLawSourceArrivals = p.pgTable(
  "case_law_source_arrivals",
  {
    sourceId: safeUuid<"caseLawSource">("source_id")
      .primaryKey()
      .references(() => caseLawSources.id, { onDelete: "cascade" }),
    addedLastWeek: p.integer("added_last_week").notNull(),
    countedAt: timestamptz("counted_at").notNull(),
  },
  (t) => [
    p.check(
      "case_law_source_arrivals_added_nonnegative",
      sql`${t.addedLastWeek} >= 0`,
    ),
    ...removalSnapshotPolicies(),
    p.pgPolicy("case_law_source_arrival_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_source_arrivals'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_source_arrivals'::regclass)`,
    }),
    p.pgPolicy("public_law_reader_access", {
      for: "select",
      to: stellaPublicLawReader,
      using: sql`EXISTS (
        SELECT 1
        FROM ${caseLawSources} AS arrival_source
        WHERE arrival_source.id = ${t.sourceId}
          AND ${redistributableCaseLawSourceFor(sql`arrival_source.descriptor`)}
      )`,
    }),
  ],
);

/** The stored coverage answer, naming any parts its refresh could not read. */
export const caseLawCoverageSummaries = p.pgTable(
  "case_law_coverage_summaries",
  {
    key: p.text().primaryKey(),
    sourcePolicy: p.text("source_policy").notNull(),
    answer: jsonb().notNull(),
    generatedAt: timestamptz("generated_at").notNull(),
  },
  (t) => [
    p.check("case_law_coverage_summaries_singleton", sql`${t.key} = 'current'`),
    p.check(
      "case_law_coverage_summaries_policy_array",
      sql`jsonb_typeof(${t.sourcePolicy}::text::jsonb) = 'array'`,
    ),
    ...removalSnapshotPolicies(),
    p.pgPolicy("case_law_coverage_summary_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_coverage_summaries'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_coverage_summaries'::regclass)`,
    }),
  ],
);

/**
 * Where the standing resolution walk had got to.
 *
 * The walk is correct without this: settled rows leave the pending predicate,
 * so a restart from the beginning loses no work. What it loses is time: the
 * left edge of the burn-down index carries entries autovacuum has not
 * reclaimed yet, and every restart re-reads them before reaching live work.
 * Persisting the pair the walk stopped on skips straight past them.
 *
 * A stale cursor can only cost a delay, never a missed row: the walk wraps to
 * the beginning when a batch comes back empty, which is also what picks up
 * rows an arriving decision put back behind the cursor.
 */
export const caseLawCitationResolutionProgress = p.pgTable(
  "case_law_citation_resolution_progress",
  {
    /** One lane today; the column exists so a second can land as a row. */
    scope: p.text({ enum: CITATION_RESOLUTION_SCOPES }).primaryKey(),
    /** The `(citing decision, citation)` pair the last batch stopped on. */
    cursorCitingDecisionId: safeUuid<"caseLawDecision">(
      "cursor_citing_decision_id",
    ),
    cursorCitationId: safeUuid<"caseLawCitation">("cursor_citation_id"),
    updatedAt: timestamptz("updated_at")
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    p.check(
      "case_law_citation_resolution_progress_scope_values",
      sql`${t.scope} IN (${sql.join(CITATION_RESOLUTION_SCOPE_SQL_VALUES, sql.raw(","))})`,
    ),
    // Half a keyset is not a position. Either both columns name where the
    // walk stopped or neither does and it starts from the beginning.
    p.check(
      "case_law_citation_resolution_progress_cursor_pair",
      sql`(${t.cursorCitingDecisionId} IS NULL) = (${t.cursorCitationId} IS NULL)`,
    ),
    ...globalCaseLawPolicies(),
  ],
);

/**
 * Where the citation-authority sweep is in its current pass.
 *
 * The pass walks decisions in id order and writes only the ones whose value
 * moved, so the schedule cannot live on the rows it leaves alone. One row:
 * the decision the last batch stopped on (null between passes) and when the
 * current or last pass began, which is what says the next one is due. It also
 * keeps the decisions the sweep skipped, held by another writer, when it last
 * reached them: one that is there when the next pass skips it too is reported.
 */
export const caseLawCitationAuthoritySweep = p.pgTable(
  "case_law_citation_authority_sweep",
  {
    scope: p.text({ enum: CITATION_AUTHORITY_SWEEP_SCOPES }).primaryKey(),
    cursorDecisionId: safeUuid<"caseLawDecision">("cursor_decision_id"),
    /** Decisions another writer held when the sweep last reached them. */
    skippedDecisionIds: p
      .uuid("skipped_decision_ids")
      .array()
      .$type<SafeId<"caseLawDecision">>()
      .notNull()
      .default([]),
    passStartedAt: timestamptz("pass_started_at"),
    updatedAt: timestamptz("updated_at").defaultNow().notNull(),
  },
  (t) => [
    p.check(
      "case_law_citation_authority_sweep_scope_values",
      sql`${t.scope} IN (${sql.join(CITATION_AUTHORITY_SWEEP_SCOPE_SQL_VALUES, sql.raw(","))})`,
    ),
    ...globalCaseLawPolicies(),
  ],
);

/**
 * One pass of the citation-resolution census: a snapshot of the resolver's
 * populations, taken in bounded steps.
 *
 * The walk over ambiguous keys is keyset-ordered by key and resumes from
 * `cursor_key`, so a run that stops at its per-run bound is continued by the
 * next invocation rather than restarted; `status` says which case a reader
 * is looking at, because a partial count compared with a full one reads as
 * a drop that never happened.
 */
export const caseLawCitationResolutionCensusRuns = p.pgTable(
  "case_law_citation_resolution_census_runs",
  {
    id: pUuid<"caseLawCitationResolutionCensusRun">().primaryKey(),
    status: p.text({ enum: CITATION_CENSUS_RUN_STATUSES }).notNull(),
    startedAt: timestamptz("started_at").defaultNow().notNull(),
    finishedAt: timestamptz("finished_at"),
    /** Ambiguous keys classified so far, over every batch of the run. */
    keysScanned: p.integer("keys_scanned").default(0).notNull(),
    /**
     * Where the baseline walk over precedent citations stands: the last
     * `(citing_decision_id, id)` counted, the resolver's own keyset axis.
     * Null before the first batch.
     */
    cursorCitingDecisionId: safeUuid<"caseLawDecision">(
      "cursor_citing_decision_id",
    ),
    cursorCitationId: safeUuid<"caseLawCitation">("cursor_citation_id"),
    /** The last ambiguous key classified; null before the first batch. */
    cursorKey: p.varchar("cursor_key", { length: 128 }),
    updatedAt: timestamptz("updated_at")
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    p
      .index("case_law_citation_resolution_census_runs_started_idx")
      .on(t.startedAt),
    p.check(
      "case_law_citation_resolution_census_runs_status_values",
      sql`${t.status} IN (${sql.join(
        CITATION_CENSUS_RUN_STATUSES.map((status) => sql`${status}`),
        sql.raw(","),
      )})`,
    ),
    // A finished run is a complete one and a complete run is finished.
    p.check(
      "case_law_citation_resolution_census_runs_finished_pair",
      sql`(${t.finishedAt} IS NULL) = (${t.status} <> 'complete')`,
    ),
    // The baseline keyset is a pair: half of one names no citation.
    p.check(
      "case_law_citation_resolution_census_runs_cursor_pair",
      sql`(${t.cursorCitingDecisionId} IS NULL) = (${t.cursorCitationId} IS NULL)`,
    ),
    // At most one open run, so overlapping invocations share one walk.
    p
      .uniqueIndex("case_law_citation_resolution_census_runs_open_uidx")
      .on(sql`(true)`)
      .where(sql`${t.status} <> 'complete'`),
    ...globalCaseLawPolicies(),
  ],
);

/**
 * One counted population of one run: precedent citations from decisions of
 * (`country`, `court`), split by `kind` into a status, the rule that
 * resolved them, or the shape of an ambiguous key's holders. `keys` is the
 * number of distinct citation keys behind the count and is only meaningful
 * for shapes.
 */
export const caseLawCitationResolutionCensus = p.pgTable(
  "case_law_citation_resolution_census",
  {
    runId: safeUuid<"caseLawCitationResolutionCensusRun">("run_id").notNull(),
    country: p.varchar("country", { length: 3 }).notNull(),
    court: p.text("court").notNull(),
    kind: p.text({ enum: CITATION_CENSUS_ROW_KINDS }).notNull(),
    /** A status, a rule id or a shape, as `kind` says. */
    bucket: p.varchar("bucket", { length: 32 }).notNull(),
    keys: p.integer("keys").default(0).notNull(),
    citations: p.integer("citations").default(0).notNull(),
  },
  (t) => [
    p.primaryKey({
      name: "case_law_citation_resolution_census_pk",
      columns: [t.runId, t.country, t.court, t.kind, t.bucket],
    }),
    // Named by hand: the generated names exceed Postgres's 63-byte limit.
    p
      .foreignKey({
        name: "case_law_citation_resolution_census_run_fk",
        columns: [t.runId],
        foreignColumns: [caseLawCitationResolutionCensusRuns.id],
      })
      .onDelete("cascade"),
    p.check(
      "case_law_citation_resolution_census_kind_values",
      sql`${t.kind} IN (${sql.join(
        CITATION_CENSUS_ROW_KINDS.map((kind) => sql`${kind}`),
        sql.raw(","),
      )})`,
    ),
    // The bucket vocabulary follows the kind; a shape name under `status`
    // or a status under `shape` is a writer bug the table should refuse.
    p.check(
      "case_law_citation_resolution_census_bucket_values",
      sql`(${t.kind} = 'status' AND ${t.bucket} IN (${sql.join(
        CITATION_RESOLUTION_STATUS_SQL_VALUES,
        sql.raw(","),
      )}))
        OR (${t.kind} = 'rule' AND ${t.bucket} IN (${sql.join(
          CITATION_CENSUS_RULE_BUCKETS.map((bucket) => sql`${bucket}`),
          sql.raw(","),
        )}))
        OR (${t.kind} = 'shape' AND ${t.bucket} IN (${sql.join(
          CITATION_AMBIGUITY_SHAPES.map((shape) => sql`${shape}`),
          sql.raw(","),
        )}))`,
    ),
    ...globalCaseLawPolicies(),
  ],
);

export const caseLawPolarityRules = p.pgTable(
  "case_law_polarity_rules",
  {
    id: pUuid<"caseLawPolarityRule">().primaryKey(),
    pattern: p.varchar("pattern", { length: 512 }).notNull(),
    kind: p
      .text("kind", { enum: POLARITY_RULE_KINDS })
      .default(POLARITY_RULE_KIND.STANCE)
      .notNull(),
    polarity: p.varchar("polarity", { length: 16 }).$type<Polarity>().notNull(),
    language: p.varchar("language", { length: 8 }).notNull(),
    source: p
      .varchar("source", { length: 16 })
      .$type<RuleSource>()
      .notNull()
      .default(RULE_SOURCE.MANUAL),
    confidence: p.doublePrecision("confidence").notNull().default(1),
    matchCount: p.integer("match_count").notNull().default(0),
    surfaceForms: jsonb("surface_forms").$type<string[]>().default([]),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
    updatedAt: timestamptz("updated_at")
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    p.index("case_law_polarity_rules_lang_idx").on(t.language),
    p
      .uniqueIndex("case_law_polarity_rules_pattern_lang_idx")
      .on(t.pattern, t.language),
    p.check(
      "polarity_rules_kind_values",
      sql`${t.kind} IN (${sql.join(
        POLARITY_RULE_KINDS.map((kind) => sql`${kind}`),
        sql.raw(","),
      )})`,
    ),
    p.check(
      "polarity_rules_form_neutral",
      sql`${t.kind} <> ${POLARITY_RULE_KIND.FORM} OR ${t.polarity} = ${POLARITY.NEUTRAL}`,
    ),
    p.check(
      "polarity_rules_polarity_values",
      sql`${t.polarity} IN (${sql.join(POLARITY_SQL_VALUES, sql.raw(","))})`,
    ),
    p.check(
      "polarity_rules_source_values",
      sql`${t.source} IN (${sql.join(RULE_SOURCE_SQL_VALUES, sql.raw(","))})`,
    ),
    ...globalCaseLawPolicies(),
    ...caseLawAnalysisReaderPolicies(),
  ],
);

/** Where a citation review is recorded and who produced it. */
const citationReviewProvenanceColumns = () => ({
  /** Opaque reference to where the review is recorded. */
  reviewRef: p.varchar("review_ref", { length: 200 }).notNull(),
  /**
   * Who produced the label; decides which review stands when another
   * arrives (`CITATION_REVIEW_ORIGIN_PRECEDENCE`). The provenance columns
   * below are set exactly when a model produced it.
   */
  origin: p.text("origin", { enum: CITATION_REVIEW_ORIGINS }).notNull(),
  model: p.text("model"),
  promptVersion: p.text("prompt_version"),
  promptSha256: p.varchar("prompt_sha256", { length: 64 }),
  /** Digest of the passage the label was read from. */
  evidenceSha256: p.varchar("evidence_sha256", { length: 64 }),
  /** Digest of the decision content hash and sections the model read. */
  textRevisionSha256: p.varchar("text_revision_sha256", { length: 64 }),
  runId: p.text("run_id"),
  producedAt: timestamptz("produced_at"),
  /** When the current review was made; a changed review moves it. */
  reviewedAt: timestamptz("reviewed_at").defaultNow().notNull(),
  updatedAt: timestamptz("updated_at").defaultNow().notNull(),
});

type CitationReviewProvenanceTable = Record<
  | "textRevisionSha256"
  | "reviewRef"
  | "origin"
  | "model"
  | "promptVersion"
  | "promptSha256"
  | "evidenceSha256"
  | "runId"
  | "producedAt",
  SQLWrapper
>;

/** A model-produced review carries its full provenance; a human one none. */
const citationReviewProvenanceChecks = (
  prefix: string,
  t: CitationReviewProvenanceTable,
) => [
  p.check(
    `${prefix}_text_revision_sha256`,
    sql`${t.textRevisionSha256} IS NULL OR ${t.textRevisionSha256} ~ '^[0-9a-f]{64}$'`,
  ),
  p.check(`${prefix}_review_ref_non_empty`, sql`${t.reviewRef} <> ''`),
  p.check(
    `${prefix}_origin_values`,
    sql`${t.origin} IN (${sql.join(CITATION_REVIEW_ORIGIN_SQL_VALUES, sql.raw(","))})`,
  ),
  p.check(
    `${prefix}_origin_provenance`,
    sql`(${t.origin} IN (${sql.raw(`'${CITATION_REVIEW_ORIGIN.HUMAN_REVIEW}'`)})
        AND ${t.model} IS NULL AND ${t.promptVersion} IS NULL
        AND ${t.promptSha256} IS NULL AND ${t.evidenceSha256} IS NULL
        AND ${t.runId} IS NULL AND ${t.producedAt} IS NULL)
      OR (${t.origin} IN (${sql.join(AI_CITATION_REVIEW_ORIGIN_SQL_VALUES, sql.raw(","))})
        AND ${t.model} IS NOT NULL AND ${t.promptVersion} IS NOT NULL
        AND ${t.promptSha256} IS NOT NULL AND ${t.evidenceSha256} IS NOT NULL
        AND ${t.runId} IS NOT NULL AND ${t.producedAt} IS NOT NULL)`,
  ),
];

/**
 * A reviewed polarity for one citation of one decision.
 *
 * Keyed on the citing decision and the citation key rather than on the
 * citation row: a refresh deletes and re-inserts every citation row of the
 * decision under new ids, and the review has to outlive that. The pipeline
 * re-applies it to the new rows as they are written, and no classifier pass
 * overwrites a row it covers.
 */
export const caseLawCitationReviews = p.pgTable(
  "case_law_citation_reviews",
  {
    id: pUuid<"caseLawCitationReview">().primaryKey(),
    citingDecisionId:
      safeUuid<"caseLawDecision">("citing_decision_id").notNull(),
    /** Same key as `case_law_citations.citation_key`. */
    citationKey: p.varchar("citation_key", { length: 128 }).notNull(),
    polarity: p
      .varchar("polarity", { length: 16 })
      .$type<ReviewablePolarity>()
      .notNull(),
    ...citationReviewProvenanceColumns(),
  },
  (t) => [
    p
      .foreignKey({
        columns: [t.citingDecisionId],
        foreignColumns: [caseLawDecisions.id],
        name: "case_law_citation_reviews_citing_decision_fk",
      })
      .onDelete("cascade"),
    p
      .uniqueIndex("case_law_citation_reviews_citation_idx")
      .on(t.citingDecisionId, t.citationKey),
    p.check(
      "citation_reviews_polarity_values",
      sql`${t.polarity} IN (${sql.join(REVIEWABLE_POLARITY_SQL_VALUES, sql.raw(","))})`,
    ),
    p.check(
      "citation_reviews_citation_key_non_empty",
      sql`${t.citationKey} <> ''`,
    ),
    ...citationReviewProvenanceChecks("citation_reviews", t),
    ...caseLawIngestionOnlyPolicies(),
  ],
);

/** Reviewed doctrine keyed to survive citation refreshes. */
export const caseLawCitationDoctrineReviews = p.pgTable.withRLS(
  "case_law_citation_doctrine_reviews",
  {
    id: pUuid<"caseLawCitationDoctrineReview">().primaryKey(),
    citingDecisionId:
      safeUuid<"caseLawDecision">("citing_decision_id").notNull(),
    /** Same key as `case_law_citations.citation_key`. */
    citationKey: p.varchar("citation_key", { length: 128 }).notNull(),
    doctrinalTreatment: p
      .varchar("doctrinal_treatment", {
        length: 16,
        enum: DOCTRINAL_TREATMENTS,
      })
      .notNull(),
    /** Verbatim passage supporting a distinguishes or limits finding. */
    evidenceQuote: p.text("evidence_quote"),
    ...citationReviewProvenanceColumns(),
  },
  (t) => [
    p
      .foreignKey({
        columns: [t.citingDecisionId],
        foreignColumns: [caseLawDecisions.id],
        name: "case_law_citation_doctrine_reviews_citing_decision_fk",
      })
      .onDelete("cascade"),
    p
      .uniqueIndex("case_law_citation_doctrine_reviews_citation_idx")
      .on(t.citingDecisionId, t.citationKey),
    p.check(
      "citation_doctrine_reviews_treatment_values",
      sql`${t.doctrinalTreatment} IN (${sql.join(DOCTRINAL_TREATMENT_SQL_VALUES, sql.raw(","))})`,
    ),
    p.check(
      "citation_doctrine_reviews_citation_key_non_empty",
      sql`${t.citationKey} <> ''`,
    ),
    ...citationReviewProvenanceChecks("citation_doctrine_reviews", t),
    p.check(
      "citation_doctrine_reviews_evidence_quote_required",
      sql`${t.doctrinalTreatment} = 'not_stated' OR (${t.evidenceQuote} IS NOT NULL AND btrim(${t.evidenceQuote}) <> '')`,
    ),
    p.pgPolicy("citation_doctrine_reviews_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_citation_doctrine_reviews'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_citation_doctrine_reviews'::regclass)`,
    }),
    ...caseLawIngestionOnlyPolicies(),
    ...publicLawReaderPolicies(),
  ],
);

// ---------------------------------------------------------------------------
// Case Law — Tenant-scoped tables
// ---------------------------------------------------------------------------

export const caseLawMatterLinks = p.pgTable(
  "case_law_matter_links",
  {
    id: pUuid<"caseLawMatterLink">().primaryKey(),
    /**
     * The linked decision. Its key restricts deletes: a link and its note are
     * the user's, so removing a decision row refuses while one names it
     * (`decisionMatterLinkExistsSql`) rather than cascading them away.
     */
    decisionId: safeUuid<"caseLawDecision">("decision_id")
      .notNull()
      .references(() => caseLawDecisions.id, { onDelete: "restrict" }),
    workspaceId: safeWorkspaceId("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    note: p.text(),
    linkedBy: p
      .text("linked_by")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
  },
  (t) => [
    p
      .uniqueIndex("case_law_matter_links_decision_ws_idx")
      .on(t.decisionId, t.workspaceId),
    p.index("case_law_matter_links_workspace_idx").on(t.workspaceId),
    ...wsPolicies({ columns: t }),
  ],
);

// ---------------------------------------------------------------------------
// Case Law — Research questions and answers (organization-scoped)
// ---------------------------------------------------------------------------

const CASE_LAW_RESEARCH_ANSWER_TYPE_SQL_VALUES =
  CASE_LAW_RESEARCH_ANSWER_TYPES.map((type) => sql.raw(`'${type}'`));

const CASE_LAW_RESEARCH_ANSWER_STATE_SQL_VALUES =
  CASE_LAW_RESEARCH_ANSWER_STATES.map((state) => sql.raw(`'${state}'`));

/**
 * One question the organization asks of every decision it looks at.
 *
 * `content` is a matter property's content: the same kinds, the same select
 * options and fallback, validated by the same schema, so a cell renders through
 * the property model rather than a parallel one. `tool` is the model
 * configuration the answers were produced with, so a later change can be told
 * apart from a re-run.
 *
 * The organization is the column's only parent: that is what makes an answer
 * reusable on every search that surfaces the decision.
 */
export const caseLawResearchColumns = p.pgTable(
  "case_law_research_columns",
  {
    id: pUuid<"caseLawResearchColumn">().primaryKey(),
    organizationId: safeOrganizationId("organization_id").notNull(),
    /** Who asked the question; every member of the organization sees it. */
    createdBy: p.text("created_by"),
    position: p.integer().notNull(),
    question: p.varchar({ length: 512 }).notNull(),
    content: jsonb().$type<CaseLawResearchColumnContent>().notNull(),
    tool: jsonb().$type<CaseLawResearchColumnTool>().notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    p
      .foreignKey({
        name: "clrc_created_by_fk",
        columns: [t.createdBy],
        foreignColumns: [user.id],
      })
      .onDelete("set null"),
    // Composite tenant key for the answers table.
    p.unique("case_law_research_columns_id_org_unq").on(t.id, t.organizationId),
    // Access path for the only list there is now: the organization's columns
    // in their display order.
    p.index("clrc_org_position_idx").on(t.organizationId, t.position, t.id),
    // The content's kind is the column's answer type, so the check is on the
    // document rather than on a second column that could disagree with it.
    p.check(
      "case_law_research_columns_content_check",
      sql`(jsonb_typeof(${t.content}) = 'object' AND ${t.content}->'version' = '1'::jsonb AND ${t.content}->>'type' IN (${sql.join(CASE_LAW_RESEARCH_ANSWER_TYPE_SQL_VALUES, sql`, `)})) IS TRUE`,
    ),
    ...orgPolicies(),
  ],
);

/**
 * One cell: a column's answer for one decision. Cached per (column, decision)
 * and recomputed only on an explicit re-run or when the question changes. The
 * state names why a cell has no answer; `decisionId` carries no foreign key
 * for the same reason the dispositions table does not.
 */
export const caseLawResearchAnswers = p.pgTable(
  "case_law_research_answers",
  {
    columnId: safeUuid<"caseLawResearchColumn">("column_id").notNull(),
    organizationId: safeOrganizationId("organization_id").notNull(),
    decisionId: safeUuid<"caseLawDecision">("decision_id").notNull(),
    state: p.text({ enum: CASE_LAW_RESEARCH_ANSWER_STATES }).notNull(),
    /**
     * Which run owns this cell while it is `pending`. A run claims the cells
     * it queued under one id and writes only the rows still holding it, so a
     * run that stalled past the stale window and woke up again cannot
     * overwrite the answer the run that reclaimed its cells produced.
     */
    claimId: safeUuid<"caseLawResearchAnswerClaim">("claim_id"),
    /** The same content a workspace field holds, in the column's kind. */
    answer: jsonb().$type<FieldContent>(),
    run: jsonb().$type<CaseLawResearchAnswerRun>(),
    /** A short reason class for `failed`; never the provider's message. */
    failureReason: p.varchar("failure_reason", {
      length: 64,
      enum: CASE_LAW_RESEARCH_ANSWER_FAILURE_REASONS,
    }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (t) => [
    p.primaryKey({
      columns: [t.columnId, t.decisionId],
      name: "case_law_research_answers_pk",
    }),
    p
      .foreignKey({
        name: "clra_column_org_fk",
        columns: [t.columnId, t.organizationId],
        foreignColumns: [
          caseLawResearchColumns.id,
          caseLawResearchColumns.organizationId,
        ],
      })
      .onDelete("cascade"),
    p.index("clra_column_state_idx").on(t.columnId, t.state),
    p.check(
      "case_law_research_answers_state_check",
      sql`${t.state} IN (${sql.join(CASE_LAW_RESEARCH_ANSWER_STATE_SQL_VALUES, sql`, `)})`,
    ),
    // Field content of an answerable kind. The exact shape is validated on read
    // against `fieldContentSchema`; this keeps a row that is not field content
    // at all out of the table. `IS TRUE` closes the three-valued gap: a
    // document without a `type` key makes the membership test unknown, and a
    // CHECK that evaluates to unknown is satisfied.
    p.check(
      "case_law_research_answers_answer_content_check",
      sql`(${t.answer} IS NULL OR (jsonb_typeof(${t.answer}) = 'object' AND ${t.answer}->'version' = '1'::jsonb AND ${t.answer}->>'type' IN (${sql.join(CASE_LAW_RESEARCH_ANSWER_TYPE_SQL_VALUES, sql`, `)}))) IS TRUE`,
    ),
    // An answered cell carries its answer; every other state carries none.
    p.check(
      "case_law_research_answers_answer_state_check",
      sql`(${t.state} = 'answered') = (${t.answer} IS NOT NULL)`,
    ),
    ...orgPolicies(),
  ],
);

// ---------------------------------------------------------------------------
// Case Law — Search index (global, no tenant column)
// ---------------------------------------------------------------------------

const COURT_WEIGHT_INSTANCE_SQL_VALUES = Object.values(DECISION_INSTANCE).map(
  (instance) => sql.raw(`'${instance}'`),
);

export const caseLawCourtWeights = p.pgTable(
  "case_law_court_weights",
  {
    // Seed migrations draw ids from gen_random_uuid(); see
    // 20261004120000_case_law_court_weight_id_default.
    id: pUuid<"caseLawCourtWeight">()
      .default(sql`gen_random_uuid()`)
      .primaryKey(),
    country: p.varchar({ length: 3 }).notNull(),
    courtPattern: p.varchar("court_pattern", { length: 512 }).notNull(),
    // The decision instance the row ranks; NULL ranks a matching court at
    // any instance, stated or not.
    instance: p.varchar({ length: 16 }).$type<DecisionInstance>(),
    tier: p.integer().notNull(),
    tierLabel: p.varchar("tier_label", { length: 64 }).notNull(),
    weight: p.doublePrecision().notNull(),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
  },
  (t) => [
    // One row per pattern and instance, NULL (any instance) counted as one.
    p
      .unique("case_law_court_weights_country_pattern_instance_key")
      .on(t.country, t.courtPattern, t.instance)
      .nullsNotDistinct(),
    p.check(
      "case_law_court_weights_instance_check",
      sql`${t.instance} IS NULL OR ${t.instance} IN (${sql.join(COURT_WEIGHT_INSTANCE_SQL_VALUES, sql`, `)})`,
    ),
    p.index("case_law_court_weights_country_idx").on(t.country),
    ...globalCaseLawPolicies(),
    ...caseLawAnalysisReaderPolicies(),
    ...publicLawReaderPolicies(),
  ],
);

export const caseLawCourtDirectoryRanks = p.pgTable(
  "case_law_court_directory_ranks",
  {
    country: p.text().notNull(),
    courtId: p.text("court_id").notNull(),
    tier: p.smallint().notNull(),
    weight: p.smallint().notNull(),
  },
  (t) => [
    p.primaryKey({
      name: "case_law_court_directory_ranks_pkey",
      columns: [t.country, t.courtId],
    }),
    // Row security is forced; the seed migrations write as the owner.
    p.pgPolicy("case_law_court_directory_rank_owner_access", {
      for: "all",
      to: "public",
      using: sql`true`,
      withCheck: sql`true`,
    }),
    ...globalCaseLawPolicies(),
    ...caseLawAnalysisReaderPolicies(),
    ...publicLawReaderPolicies(),
  ],
);

export const caseLawFtsConfigs = p.pgTable(
  "case_law_fts_configs",
  {
    language: p.varchar({ length: 8 }).primaryKey(),
    regconfig: p.varchar({ length: 64 }).notNull(),
    useUnaccent: p.boolean("use_unaccent").notNull().default(true),
  },
  () => [...globalCaseLawPolicies(), ...publicLawReaderPolicies()],
);

export const caseLawSearchDocuments = p.pgTable(
  "case_law_search_documents",
  {
    decisionId: safeUuid<"caseLawDecision">("decision_id")
      .primaryKey()
      .references(() => caseLawDecisions.id, {
        onDelete: "cascade",
      }),
    title: p.text().notNull().default(""),
    searchableText: p.text("searchable_text").notNull().default(""),
    language: p.varchar("language", { length: 10 }),
    regconfig: p.varchar({ length: 64 }).notNull().default("simple"),
    previewGeneration: p.uuid("preview_generation"),
    tsv: tsvector(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p.index("case_law_search_docs_tsv_idx").using("gin", table.tsv),
    ...globalCaseLawPolicies(),
    ...publicLawReaderPolicies(),
  ],
);

export const CASE_LAW_SEARCH_BACKFILL_FAILURE_STATUSES = [
  "cooldown",
  "parked",
] as const;

export const CASE_LAW_SEARCH_BACKFILL_FAILURE_STATUS = {
  COOLDOWN: CASE_LAW_SEARCH_BACKFILL_FAILURE_STATUSES[0],
  PARKED: CASE_LAW_SEARCH_BACKFILL_FAILURE_STATUSES[1],
} as const;

export const caseLawSearchBackfillFailures = p.pgTable(
  "case_law_search_backfill_failures",
  {
    decisionId: safeUuid<"caseLawDecision">("decision_id").primaryKey(),
    sourceUpdatedAt: timestamptz("source_updated_at").notNull(),
    attemptCount: p.integer("attempt_count").notNull(),
    lastErrorClass: p.varchar("last_error_class", { length: 80 }).notNull(),
    status: p
      .varchar({ length: 16, enum: CASE_LAW_SEARCH_BACKFILL_FAILURE_STATUSES })
      .notNull(),
    nextEligibleAt: timestamptz("next_eligible_at"),
    lastFailedAt: timestamptz("last_failed_at").notNull(),
  },
  (t) => [
    p
      .foreignKey({
        name: "case_law_search_backfill_failure_decision_fk",
        columns: [t.decisionId],
        foreignColumns: [caseLawDecisions.id],
      })
      .onDelete("cascade"),
    p
      .index("case_law_search_backfill_failures_status_idx")
      .on(t.status)
      .where(eq(t.status, CASE_LAW_SEARCH_BACKFILL_FAILURE_STATUS.PARKED)),
    p.check(
      "case_law_search_backfill_failures_attempt_nonnegative",
      sql`${t.attemptCount} >= 0`,
    ),
    p.check(
      "case_law_search_backfill_failures_status_values",
      sql`${t.status} IN (${sql.join(
        Object.values(CASE_LAW_SEARCH_BACKFILL_FAILURE_STATUS).map(
          (value) => sql`${value}`,
        ),
        sql`, `,
      )})`,
    ),
    p.check(
      "case_law_search_backfill_failures_schedule_shape",
      sql`(${t.status} = ${CASE_LAW_SEARCH_BACKFILL_FAILURE_STATUS.COOLDOWN} AND ${t.nextEligibleAt} IS NOT NULL) OR (${t.status} = ${CASE_LAW_SEARCH_BACKFILL_FAILURE_STATUS.PARKED} AND ${t.nextEligibleAt} IS NULL)`,
    ),
    ...caseLawIngestionOnlyPolicies(),
  ],
);

const CASE_LAW_ANALYSIS_FAILURE_CODE_SQL_VALUES =
  CASE_LAW_ANALYSIS_FAILURE_CODES.map((code) => sql.raw(`'${code}'`));

const AI_SETTINGS_FAILURE_KIND_SQL_VALUES = AI_SETTINGS_FAILURE_KINDS.map(
  (kind) => sql.raw(`'${kind}'`),
);

/**
 * How a reader's last analysis run of a decision failed, one row per decision
 * and reader key. Kept apart from the decision row, which every reader
 * shares: a failure under one key must stay recorded while another reader
 * runs with theirs. Only the owner connection that runs the analysis reads or
 * writes it.
 */
export const caseLawAnalysisFailures = p.pgTable.withRLS(
  "case_law_analysis_failures",
  {
    decisionId: safeUuid<"caseLawDecision">("decision_id").notNull(),
    keyTag: p.text("key_tag").notNull(),
    inputFingerprint: p.text("input_fingerprint").notNull(),
    code: p.text({ enum: CASE_LAW_ANALYSIS_FAILURE_CODES }).notNull(),
    keySource: p
      .text("key_source", { enum: CASE_LAW_ANALYSIS_KEY_SOURCES })
      .notNull(),
    provider: p.text(),
    /** Redacted provider reason, visible only to the organization whose run failed. */
    providerDiagnostic: jsonb(
      "provider_diagnostic",
    ).$type<ProviderDiagnostic>(),
    /** What the organization fixes in its AI settings, where that ended the run. */
    settingsFailure: p.text("settings_failure", {
      enum: AI_SETTINGS_FAILURE_KINDS,
    }),
    recordedAt: timestamptz("recorded_at").notNull(),
    /** Time the provider asked not to be called before; no run starts until then. */
    retryAfter: timestamptz("retry_after"),
  },
  (t) => [
    p.primaryKey({
      name: "case_law_analysis_failures_pkey",
      columns: [t.decisionId, t.keyTag],
    }),
    p
      .foreignKey({
        name: "case_law_analysis_failure_decision_fk",
        columns: [t.decisionId],
        foreignColumns: [caseLawDecisions.id],
      })
      .onDelete("cascade"),
    p.index("case_law_analysis_failures_recorded_at_idx").on(t.recordedAt),
    p.check(
      "case_law_analysis_failures_code_values",
      sql`${t.code} IN (${sql.join(CASE_LAW_ANALYSIS_FAILURE_CODE_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "case_law_analysis_failures_settings_failure_values",
      sql`${t.settingsFailure} IN (${sql.join(AI_SETTINGS_FAILURE_KIND_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "case_law_analysis_failures_key_shape",
      sql`(${t.keySource} = 'organization' AND ${t.provider} IS NOT NULL) OR (${t.keySource} = 'platform' AND ${t.provider} IS NULL)`,
    ),
    p.pgPolicy("case_law_analysis_failure_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_analysis_failures'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_analysis_failures'::regclass)`,
    }),
  ],
);

export const caseLawSearchDocumentPreviewPassages = p.pgTable(
  "case_law_search_document_preview_passages",
  {
    decisionId: safeUuid<"caseLawDecision">("decision_id")
      .notNull()
      .references(() => caseLawSearchDocuments.decisionId, {
        onDelete: "cascade",
      }),
    generation: p.uuid().notNull(),
    ordinal: p.integer().notNull(),
    content: p.text().notNull(),
    tsv: tsvector().notNull(),
  },
  (table) => [
    p.primaryKey({
      columns: [table.decisionId, table.generation, table.ordinal],
      name: "case_law_search_document_preview_passages_pk",
    }),
    p
      .index("case_law_preview_passages_lookup_idx")
      .on(table.decisionId, table.generation, table.ordinal),
    p.index("case_law_preview_passages_tsv_idx").using("gin", table.tsv),
    ...globalCaseLawPolicies(),
  ],
);

// ---------------------------------------------------------------------------
// Case Law — Ingestion observability
// ---------------------------------------------------------------------------

const INGESTION_CYCLE_OUTCOME_SQL_VALUES = CYCLE_OUTCOMES.map((outcome) =>
  sql.raw(`'${outcome}'`),
);

export const caseLawIngestionEvents = p.pgTable(
  "case_law_ingestion_events",
  {
    id: pUuid<"caseLawIngestionEvent">().primaryKey(),
    sourceId: safeUuid<"caseLawSource">("source_id")
      .notNull()
      .references(() => caseLawSources.id, { onDelete: "cascade" }),
    status: p.varchar({ length: 16, enum: CYCLE_OUTCOMES }).notNull(),
    pauseReason: p.varchar("pause_reason", {
      length: 64,
      enum: [
        INGESTION_PAUSE_REASON.DECISION_ALLOWANCE_EXHAUSTED,
        INGESTION_PAUSE_REASON.LOAD_GOVERNOR_YIELD,
      ],
    }),
    inserted: p.integer().notNull().default(0),
    skipped: p.integer().notNull().default(0),
    searchVectorFailures: p
      .integer("search_vector_failures")
      .notNull()
      .default(0),
    pagesProcessed: p.integer("pages_processed").notNull().default(0),
    cursorBefore: p.text("cursor_before"),
    cursorAfter: p.text("cursor_after"),
    durationMs: p.integer("duration_ms").notNull(),
    errorMessage: p.varchar("error_message", { length: 2048 }),
    startedAt: timestamptz("started_at").notNull(),
    finishedAt: timestamptz("finished_at").defaultNow().notNull(),
  },
  (t) => [
    p.check(
      "case_law_ingestion_events_status_valid",
      sql`${t.status} IN (${sql.join(INGESTION_CYCLE_OUTCOME_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "case_law_ingestion_events_pause_reason_valid",
      sql`(${t.status} = '${sql.raw(CYCLE_OUTCOME.PAUSED)}' AND ${t.pauseReason} IS NOT NULL AND ${t.pauseReason} IN (${sql.raw(
        Object.values(INGESTION_PAUSE_REASON)
          .map((reason) => `'${reason}'`)
          .join(", "),
      )})) OR (${t.status} <> '${sql.raw(CYCLE_OUTCOME.PAUSED)}' AND ${t.pauseReason} IS NULL)`,
    ),
    p.index("case_law_ingestion_events_source_idx").on(t.sourceId),
    p.index("case_law_ingestion_events_finished_idx").on(t.finishedAt),
    p
      .index("case_law_ingestion_events_source_finished_idx")
      .on(t.sourceId, t.finishedAt.desc(), t.id.desc()),
    // Keep paused cycles out of both ends of a bounded failure-run scan.
    p
      .index("case_law_ingestion_events_source_attempt_idx")
      .on(
        t.sourceId,
        t.finishedAt.desc().nullsFirst(),
        t.id.desc().nullsFirst(),
      )
      .where(sql`${t.status} <> '${sql.raw(CYCLE_OUTCOME.PAUSED)}'`),
    // The latest completed attempt, so a run of attempts that did not
    // complete is bounded without reading it (`case_law_source_failure_runs`).
    p
      .index("case_law_ingestion_events_source_completed_idx")
      .on(t.sourceId, t.finishedAt.desc(), t.id.desc())
      .where(sql`${t.status} = '${sql.raw(CYCLE_OUTCOME.COMPLETED)}'`),
    ...globalCaseLawPolicies(),
  ],
);

/** Replay inputs for rejected records; never exposed through public failure summaries. */
export const caseLawIngestionFailureEvidence = p.pgTable(
  "case_law_ingestion_failure_evidence",
  {
    sourceId: safeUuid<"caseLawSource">("source_id").notNull(),
    recordIdentity: p.varchar("record_identity", { length: 256 }).notNull(),
    identityKind: p
      .varchar("identity_kind", {
        length: 32,
        enum: INGESTION_FAILURE_IDENTITY_KINDS,
      })
      .notNull(),
    sourceDocumentId: p.varchar("source_document_id", { length: 256 }),
    payloadHash: p.varchar("payload_hash", { length: 64 }).notNull(),
    observationOrder: p
      .bigint("observation_order", { mode: "bigint" })
      .notNull(),
    observedAt: timestamptz("observed_at").notNull(),
    /** Versioned JSON text with explicit base64 binary fields; retained verbatim. */
    payload: p.text().notNull(),
    errorType: p.varchar("error_type", { length: 128 }).notNull(),
    refusedTextRule: p
      .varchar("refused_text_rule", { length: 64 })
      .$type<SharedTextRuleId>(),
    refusedTextRuleVersion: p.integer("refused_text_rule_version"),
    /** Legacy evidence remains unclassified until a typed failure identifies it. */
    retryClass: p
      .text("retry_class", { enum: EVIDENCE_RETRY_CLASSES })
      .default(EVIDENCE_RETRY_CLASS.UNCLASSIFIED)
      .notNull(),
    retryState: p
      .text("retry_state", { enum: EVIDENCE_RETRY_STATES })
      .default(EVIDENCE_RETRY_STATE.PENDING)
      .notNull(),
    /** Attempts spent within the current admission. */
    retryAttempts: p.integer("retry_attempts").default(0).notNull(),
    /** Additional admissions spent on this logical retry. */
    retryReadmissions: p.integer("retry_readmissions").default(0).notNull(),
    /** Earliest eligible claim or recovery time for a deferred retry. */
    retryAt: timestamptz("retry_at"),
    /** Target or settled version of a rule-triggered retry. */
    retryRuleVersion: p.integer("retry_rule_version"),
    /** Observation order pinned by the active claim. */
    retryClaimOrder: p.bigint("retry_claim_order", { mode: "bigint" }),
    legacyRefusalCheckedAt: timestamptz("legacy_refusal_checked_at"),
    retryHoldReason: p.text("retry_hold_reason", {
      enum: EVIDENCE_RETRY_HOLD_REASONS,
    }),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
  },
  (t) => [
    p
      .foreignKey({
        name: "case_law_ingestion_failure_evidence_source_fk",
        columns: [t.sourceId],
        foreignColumns: [caseLawSources.id],
      })
      .onDelete("cascade"),
    p.primaryKey({
      columns: [t.sourceId, t.recordIdentity, t.payloadHash, t.errorType],
      name: "case_law_ingestion_failure_evidence_pk",
    }),
    p.check(
      "case_law_ingestion_failure_evidence_identity_kind",
      sql`${t.identityKind} IN (${sql.join(
        INGESTION_FAILURE_IDENTITY_KINDS.map((kind) => sql`${kind}`),
        sql`, `,
      )})`,
    ),
    p
      .index("case_law_ingestion_failure_evidence_document_idx")
      .on(t.sourceId, t.sourceDocumentId),
    p
      .index(CASE_LAW_EVIDENCE_RETRY_DUE_INDEX.name)
      .on(
        t.sourceId,
        t.retryClass,
        t.retryState,
        t.retryAt.asc().nullsFirst(),
        t.observationOrder,
      ),
    p
      .index(CASE_LAW_LEGACY_REFUSAL_UNCHECKED_INDEX.name)
      .on(t.sourceId, t.recordIdentity, t.payloadHash, t.errorType)
      .where(
        sql`${t.legacyRefusalCheckedAt} IS NULL AND ${t.refusedTextRule} IS NULL AND ${t.retryClass} = 'unclassified'`,
      ),
    p.check(
      "case_law_failure_evidence_retry_values_check",
      sql`${t.retryClass} IN (${sql.join(
        EVIDENCE_RETRY_CLASSES.map((value) => sql.raw(`'${value}'`)),
        sql`, `,
      )}) AND ${t.retryState} IN (${sql.join(
        EVIDENCE_RETRY_STATES.map((value) => sql.raw(`'${value}'`)),
        sql`, `,
      )}) AND ${t.retryHoldReason} IN (${sql.join(
        EVIDENCE_RETRY_HOLD_REASONS.map((value) => sql.raw(`'${value}'`)),
        sql`, `,
      )}) AND ${t.retryAttempts} >= 0 AND ${t.retryReadmissions} >= 0
      AND (${t.retryState} = ${sql.raw(`'${EVIDENCE_RETRY_STATE.RESERVED}'`)}) = (${t.retryClaimOrder} IS NOT NULL)
      AND (${t.retryState} = ${sql.raw(`'${EVIDENCE_RETRY_STATE.HELD}'`)}) = (${t.retryHoldReason} IS NOT NULL)`,
    ),
    ...caseLawIngestionOnlyPolicies(),
    ...publicLawReaderPolicies(),
  ],
);

const EVIDENCE_RETRY_RECORD_HOLD_REASONS = ["exhausted", "withdrawn"] as const;

/** Lifetime retry accounting, retained without publisher identifiers or inputs. */
export const caseLawFailureEvidenceRetryRecords = p.pgTable(
  "case_law_failure_evidence_retry_records",
  {
    sourceId: safeUuid<"caseLawSource">("source_id").notNull(),
    recordKey: p.varchar("record_key", { length: 64 }).notNull(),
    observationOrder: p
      .bigint("observation_order", { mode: "bigint" })
      .notNull(),
    payloadHash: p.varchar("payload_hash", { length: 64 }),
    totalAttempts: p.integer("total_attempts").default(0).notNull(),
    payloadResets: p.integer("payload_resets").default(0).notNull(),
    holdReason: p.text("hold_reason", {
      enum: EVIDENCE_RETRY_RECORD_HOLD_REASONS,
    }),
  },
  (t) => [
    p.primaryKey({
      columns: [t.sourceId, t.recordKey],
      name: "case_law_failure_evidence_retry_records_pkey",
    }),
    p
      .foreignKey({
        columns: [t.sourceId],
        foreignColumns: [caseLawSources.id],
        name: "case_law_failure_evidence_retry_records_source_fk",
      })
      .onDelete("cascade"),
    p.check(
      "case_law_failure_evidence_retry_records_values_check",
      sql`${t.totalAttempts} >= 0 AND ${t.payloadResets} BETWEEN 0 AND 1 AND (${t.holdReason} IS NULL OR ${t.holdReason} IN (${sql.join(
        EVIDENCE_RETRY_RECORD_HOLD_REASONS.map((value) =>
          sql.raw(`'${value}'`),
        ),
        sql`, `,
      )})) AND (${t.payloadHash} IS NULL) = (${t.holdReason} IS NOT DISTINCT FROM 'withdrawn')`,
    ),
    ...caseLawIngestionOnlyPolicies(),
  ],
);

export const caseLawIngestionFailures = p.pgTable(
  "case_law_ingestion_failures",
  {
    id: pUuid<"caseLawIngestionFailure">().primaryKey(),
    sourceId: safeUuid<"caseLawSource">("source_id")
      .notNull()
      .references(() => caseLawSources.id, { onDelete: "cascade" }),
    caseNumber: p.varchar("case_number", { length: 256 }).notNull(),
    language: p.varchar({ length: 8 }),
    errorType: p.varchar("error_type", { length: 128 }).notNull(),
    errorMessage: p.varchar("error_message", { length: 2048 }).notNull(),
    cursor: p.text(),
    /**
     * The failing record's stable identity where its caller names one; a
     * record written again with the same identity keeps its one row.
     */
    recordIdentity: p.varchar("record_identity", { length: 256 }),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
  },
  (t) => [
    p.index("case_law_ingestion_failures_source_idx").on(t.sourceId),
    p.index("case_law_ingestion_failures_error_type_idx").on(t.errorType),
    p.index("case_law_ingestion_failures_created_idx").on(t.createdAt),
    p
      .uniqueIndex("case_law_ingestion_failures_source_record_uidx")
      .on(t.sourceId, t.recordIdentity)
      .where(isNotNull(t.recordIdentity)),
    ...globalCaseLawPolicies(),
    ...publicLawReaderPolicies(),
  ],
);

/**
 * Append-only audit trail for search-index mutations across the
 * object-store + corpus index boundary. Because canonical text and index
 * state move out of the DB transaction log, this is the record of what
 * entered, left, or was redacted from the corpus. `decisionId` is null
 * for batch/full-rebuild rows.
 */
export const caseLawIndexJobs = p.pgTable(
  "case_law_index_jobs",
  {
    id: pUuid<"caseLawIndexJob">().primaryKey(),
    /**
     * The decision the row records work on. No foreign key: the trail is the
     * append-only record of what left the corpus, so it outlives a removed
     * row, whose id `case_law_removed_decisions` keeps meaningful.
     */
    decisionId: safeUuid<"caseLawDecision">("decision_id"),
    /**
     * The generation an operation targeted, where it targeted one. An erasure
     * or a withdrawal targets whichever generations hold the document, so it
     * names none.
     */
    generation: p.varchar({ length: 64 }),
    operation: p
      .varchar({ length: 16 })
      .notNull()
      .$type<CaseLawIndexJobOperation>(),
    status: p.varchar({ length: 16 }).notNull().$type<CorpusIndexJobStatus>(),
    /** Why a `redact` row's erasure happened; none on rows recorded before. */
    erasureReason: p
      .varchar("erasure_reason", { length: 32 })
      .$type<CaseLawErasureReason>(),
    /** The run that removed the row, on a `remove` row only. */
    runId: safeUuid<"systemScriptRun">("run_id"),
    /** The succeeded `redact` row a `remove` row relied on. */
    erasureJobId: safeUuid<"caseLawIndexJob">("erasure_job_id"),
    contentHash: p.varchar("content_hash", { length: 64 }),
    errorMessage: p.varchar("error_message", { length: 2048 }),
    /**
     * Why a succeeded operation was performed, in the caller's own words.
     * Separate from `error_message`, which a reader takes as the failure of
     * the row it sits on: a withdrawal's reason filed there reads as an
     * operation that failed, which it did not.
     */
    detail: p.varchar("detail", { length: 2048 }),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
  },
  (t) => [
    p.index("case_law_index_jobs_decision_idx").on(t.decisionId),
    p.index("case_law_index_jobs_created_idx").on(t.createdAt),
    p
      .index("case_law_index_jobs_redaction_decision_idx")
      .on(t.decisionId, t.createdAt.desc())
      .where(sql`${t.operation} = 'redact' AND ${t.decisionId} IS NOT NULL`),
    p.check(
      "case_law_index_jobs_operation_values",
      sql`${t.operation} IN (${sql.join(CASE_LAW_INDEX_JOB_OPERATION_SQL_VALUES, sql.raw(","))})`,
    ),
    p.check(
      "case_law_index_jobs_erasure_reason_values",
      sql`${t.erasureReason} IS NULL OR (${t.operation} = 'redact' AND ${t.erasureReason} IN (${sql.join(CASE_LAW_ERASURE_REASON_SQL_VALUES, sql.raw(","))}))`,
    ),
    // A removal names its decision, its run and the erasure it relied on;
    // no other row names a run or an erasure.
    p.check(
      "case_law_index_jobs_removal_shape",
      sql`(${t.operation} <> 'remove' AND ${t.runId} IS NULL AND ${t.erasureJobId} IS NULL) OR (${t.operation} = 'remove' AND ${t.status} = 'succeeded' AND ${t.decisionId} IS NOT NULL AND ${t.runId} IS NOT NULL AND ${t.erasureJobId} IS NOT NULL)`,
    ),
    p.check(
      "case_law_index_jobs_status_values",
      sql`${t.status} IN (${sql.join(CORPUS_INDEX_JOB_STATUS_SQL_VALUES, sql.raw(","))})`,
    ),
    // A row that succeeded carries no failure; its reason belongs in `detail`.
    // The reverse is open on purpose: a failed row may record both what it was
    // for and what went wrong.
    p.check(
      CORPUS_INDEX_JOB_SUCCEEDED_CHECKS.case_law_index_jobs,
      sql`${t.status} <> ${CORPUS_INDEX_JOB_SUCCEEDED_SQL_VALUE} OR ${t.errorMessage} IS NULL`,
    ),
    ...globalCaseLawPolicies(),
  ],
);

// ---------------------------------------------------------------------------
// Legislation / statutes — global corpus (mirrors case law). Point-in-time
// temporal model: each row is a consolidated expression of a work (`eli`),
// valid over [version_valid_from, version_valid_to); version_valid_to NULL
// = the current consolidation. status = current | historical | repealed |
// draft. Shares the object-storage + corpus index substrate via the
// `legislation` corpus family.
// ---------------------------------------------------------------------------

export const DECISION_CITATION_STATS_STATUSES = ["pending", "exact"] as const;

/** Aggregates retain the far source and country so read policy changes are immediate. */
export const caseLawDecisionCitationStats = p.pgTable(
  "case_law_decision_citation_stats",
  {
    decisionId: safeUuid<"caseLawDecision">("decision_id").notNull(),
    direction: p.text({ enum: CITATION_DIRECTIONS }).notNull(),
    relatedYear: p.integer("related_year").notNull(),
    relatedCountry: p.varchar("related_country", { length: 3 }),
    relatedSourceId: p.uuid("related_source_id"),
    polarity: p.varchar({ length: 16, enum: POLARITIES }).notNull(),
    count: p.bigint({ mode: "number" }).notNull(),
  },
  (t) => [
    p
      .foreignKey({
        columns: [t.decisionId],
        foreignColumns: [caseLawDecisions.id],
        name: "decision_citation_stats_decision_fk",
      })
      .onDelete("cascade"),
    p
      .unique("case_law_decision_citation_stats_bucket_key")
      .on(
        t.decisionId,
        t.direction,
        t.relatedYear,
        t.relatedCountry,
        t.relatedSourceId,
        t.polarity,
      )
      .nullsNotDistinct(),
    p.check(
      "case_law_decision_citation_stats_target_shape",
      sql`
      (${t.relatedSourceId} IS NULL AND ${t.relatedCountry} IS NULL AND ${t.direction} = 'outgoing' AND ${t.relatedYear} = 0)
      OR (${t.relatedSourceId} IS NOT NULL AND ${t.relatedCountry} IS NOT NULL AND (${t.direction} = 'incoming' OR ${t.relatedYear} = 0))
    `,
    ),
    p.check(
      "case_law_decision_citation_stats_direction",
      sql`${t.direction} IN (${sql.join(
        CITATION_DIRECTIONS.map((value) => sql.raw(`'${value}'`)),
        sql`, `,
      )})`,
    ),
    p.check(
      "case_law_decision_citation_stats_nonnegative",
      sql`${t.count} >= 0`,
    ),
    p.check(
      "case_law_decision_citation_stats_polarity",
      sql`${t.polarity} IN (${sql.join(
        POLARITIES.map((value) => sql.raw(`'${value}'`)),
        sql`, `,
      )})`,
    ),
    ...globalCaseLawPolicies(),
    p.pgPolicy("public_law_reader_access", {
      for: "select",
      to: stellaPublicLawReader,
      using: sql`CASE WHEN ${t.relatedSourceId} IS NULL THEN true ELSE EXISTS (
        SELECT 1 FROM ${caseLawSources} AS citation_stats_source
        WHERE citation_stats_source.id = ${t.relatedSourceId}
          AND ${redistributableCaseLawSourceFor(sql`citation_stats_source.descriptor`)}
      ) END`,
    }),
  ],
);

/** Missing state means pending; an empty exact projection is a truthful zero. */
export const caseLawDecisionCitationStatsState = p.pgTable(
  "case_law_decision_citation_stats_state",
  {
    decisionId: safeUuid<"caseLawDecision">("decision_id").primaryKey(),
    status: p
      .text({ enum: DECISION_CITATION_STATS_STATUSES })
      .default("pending")
      .notNull(),
  },
  (t) => [
    p
      .foreignKey({
        columns: [t.decisionId],
        foreignColumns: [caseLawDecisions.id],
        name: "decision_citation_stats_state_decision_fk",
      })
      .onDelete("cascade"),
    p.check(
      "case_law_decision_citation_stats_state_status",
      sql`${t.status} IN (${sql.join(
        DECISION_CITATION_STATS_STATUSES.map((value) => sql.raw(`'${value}'`)),
        sql`, `,
      )})`,
    ),
    ...globalCaseLawPolicies(),
    p.pgPolicy("public_law_reader_access", {
      for: "select",
      to: stellaPublicLawReader,
      using: sql`true`,
    }),
  ],
);

const SITEMAP_DRAIN_PHASES = ["draining", "awaiting_visibility"] as const;

/** A published recount's safe transaction boundary, retained while its log rows drain. */
export const caseLawSitemapDrainProgress = p.pgTable(
  "case_law_sitemap_drain_progress",
  {
    country: p.text().notNull(),
    year: p.text().notNull(),
    month: p.text().notNull(),
    coveredBefore: xid8("covered_before").notNull(),
    phase: p.text({ enum: SITEMAP_DRAIN_PHASES }).notNull().default("draining"),
    retiredThrough: xid8("retired_through")
      .notNull()
      .default(sql`'0'::xid8`),
  },
  (t) => [
    p.primaryKey({ columns: [t.country, t.year, t.month] }),
    p.check(
      "case_law_sitemap_drain_phase_check",
      sql`${t.phase} IN (${sql.join(
        SITEMAP_DRAIN_PHASES.map((phase) => sql`${phase}`),
        sql`, `,
      )})`,
    ),
    p.pgPolicy("case_law_sitemap_drain_owner_access", {
      for: "all",
      to: "public",
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
);

/** Singleton strict-lower cursor for bounded sitemap refresh discovery. */
export const caseLawSitemapRefreshCursor = p.pgTable(
  "case_law_sitemap_refresh_cursor",
  {
    slot: p.integer().notNull().default(0),
    lastCountry: p.text("last_country").notNull().default(""),
    lastYear: p.text("last_year").notNull().default(""),
    lastMonth: p.text("last_month").notNull().default(""),
  },
  (t) => [
    p.primaryKey({ columns: [t.slot] }),
    p.check("case_law_sitemap_refresh_cursor_singleton", sql`${t.slot} = 0`),
    p.pgPolicy("case_law_sitemap_refresh_cursor_owner_access", {
      for: "all",
      to: "public",
      using: sql`true`,
      withCheck: sql`true`,
    }),
  ],
);

/** Exact immutable ISIR objects retained under another decision's prefix. */
export const caseLawIsirAttachmentRaw = p.pgTable(
  "case_law_isir_attachment_raw",
  {
    rawKey: p.varchar("raw_key", { length: 512 }).primaryKey(),
    sourceId: safeUuid<"caseLawSource">("source_id").notNull(),
    sourceDocumentId: p
      .varchar("source_document_id", { length: 512 })
      .notNull(),
    hostDecisionId: safeUuid<"caseLawDecision">("host_decision_id").notNull(),
    fileMark: p.varchar("file_mark", { length: 128 }).notNull(),
    courtCode: p.varchar("court_code", { length: 64 }),
    settleAfter: timestamptz("settle_after").notNull(),
    nextAttemptAt: timestamptz("next_attempt_at").defaultNow().notNull(),
  },
  (t) => [
    p
      .index("case_law_isir_attachment_raw_proceeding_idx")
      .on(t.sourceId, t.fileMark, t.courtCode, t.nextAttemptAt, t.rawKey),
    p.check(
      "case_law_isir_attachment_raw_payload_key",
      sql`${t.rawKey} ~ ('^case-law/raw/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/documents/' || ${t.hostDecisionId}::text || '/payloads/[0-9a-f]{64}$')`,
    ),
    ...caseLawIngestionOnlyPolicies(),
  ],
);

/** A bounded historical walk resumes at its last fully accounted-for key. */
export const caseLawIsirAttachmentRawScans = p.pgTable(
  "case_law_isir_attachment_raw_scans",
  {
    hostSourceId: safeUuid<"caseLawSource">("host_source_id").primaryKey(),
    afterKey: p.varchar("after_key", { length: 512 }),
    completedAt: timestamptz("completed_at"),
    unresolved: p.integer().default(0).notNull(),
    revision: p.bigint("revision", { mode: "bigint" }).default(0n).notNull(),
  },
  () => caseLawIngestionOnlyPolicies(),
);

/** Publisher headnotes linked by the court to a judgment, never part of its text. */
export const caseLawDecisionMassime = p.pgTable(
  "case_law_decision_massime",
  {
    decisionId: safeUuid<"caseLawDecision">("decision_id").notNull(),
    /** The publisher's massima number within the parent decision. */
    massimaId: p.text("massima_id").notNull(),
    /** Complete structured massima, including field presence and citations. */
    payload: jsonb().$type<Record<string, unknown>>().notNull(),
  },
  (t) => [
    p.primaryKey({
      columns: [t.decisionId, t.massimaId],
      name: "case_law_decision_massime_pk",
    }),
    p
      .foreignKey({
        name: "case_law_decision_massime_decision_fk",
        columns: [t.decisionId],
        foreignColumns: [caseLawDecisions.id],
      })
      .onDelete("cascade"),
    ...caseLawIngestionOnlyPolicies(),
  ],
);
