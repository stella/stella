import { panic } from "better-result";

// Relative with its extension: the oxlint plugin loads this file in plain Node,
// which does not resolve the `@/api` path alias.
import {
  REVIEW_COLUMN_GRANTS_BY_RELATION,
  REVIEW_VERSION_COLUMN_GRANTS_BY_RELATION,
} from "./case-law/review-column-grants.ts";

/**
 * Exact PostgreSQL columns required or permitted for the public-law reader role.
 *
 * Every relation is column-restricted. Operational cursors, source config,
 * raw publisher payloads, ingestion leases and index-repair state stay on the
 * owning service side. The runtime attestation and migration tests derive
 * from this map, so adding a field requires one explicit public-data decision.
 */
export const PUBLIC_LAW_RELATION_BY_SCHEMA_IMPORT = {
  caseLawCitationDoctrineReviews: "case_law_citation_doctrine_reviews",
  caseLawCitations: "case_law_citations",
  caseLawCollectionBodies: "case_law_collection_bodies",
  caseLawCompletenessCensus: "case_law_completeness_census",
  caseLawWithdrawalStatus: "case_law_withdrawal_status",
  caseLawVisibilityRevision: "case_law_visibility_revision",
  caseLawCorpusTombstones: "case_law_corpus_tombstones",
  caseLawCourtSentences: "case_law_court_sentences",
  caseLawCourtDirectoryRanks: "case_law_court_directory_ranks",
  caseLawCourtWeights: "case_law_court_weights",
  caseLawCoverageSlices: "case_law_coverage_slices",
  caseLawDecisionAliases: "case_law_decision_aliases",
  caseLawDecisionAnchorRedirects: "case_law_decision_anchor_redirects",
  caseLawDecisionIdentifiers: "case_law_decision_identifiers",
  caseLawDecisionJudges: "case_law_decision_judges",
  caseLawDecisionMassime: "case_law_decision_massime",
  caseLawDecisionReviews: "case_law_decision_reviews",
  publishedCaseLawDecisions: "case_law_published_decisions",
  unredactedCaseLawDecisions: "case_law_unredacted_decisions",
  caseLawDecisionCitationStats: "case_law_decision_citation_stats",
  caseLawDecisionCitationStatsState: "case_law_decision_citation_stats_state",
  caseLawPopulationProjections: "case_law_population_projections",
  caseLawPopulationCountsLive: "case_law_population_counts_live",
  caseLawPopulationDeltas: "case_law_population_deltas",
  caseLawPopulationCounts: "case_law_population_counts",
  caseLawCalendarCountsLive: "case_law_calendar_counts_live",
  caseLawCalendarDeltas: "case_law_calendar_deltas",
  caseLawCalendarCounts: "case_law_calendar_counts",
  caseLawBrowseFacetCounts: "case_law_browse_facet_counts",
  caseLawFtsConfigs: "case_law_fts_configs",
  caseLawIngestionFailureEvidence: "case_law_ingestion_failure_evidence",
  caseLawIngestionFailures: "case_law_ingestion_failures",
  caseLawJudges: "case_law_judges",
  caseLawProvisionCitations: "case_law_provision_citations",
  caseLawProvisionExtractionRevisions:
    "case_law_provision_extraction_revisions",
  caseLawProvisionExtractionRevisionsRegistry:
    "case_law_provision_extraction_revisions_registry",
  caseLawProvisionExtractions: "case_law_provision_extractions",
  caseLawReconciliationItems: "case_law_reconciliation_items",
  caseLawSearchDocuments: "case_law_search_documents",
  caseLawSitemapChanges: "case_law_sitemap_changes",
  caseLawSitemapShardFiles: "case_law_sitemap_shard_files",
  caseLawSitemapShards: "case_law_sitemap_shards",
  caseLawSourceArrivals: "case_law_source_arrivals",
  caseLawStatuteCitationCounts: "case_law_statute_citation_counts",
  caseLawStatuteCitationCountState: "case_law_statute_citation_count_state",
  caseLawSources: "case_law_sources",
  corpusIndexGenerations: "corpus_index_generations",
  corpusIndexGroupEnrollments: "corpus_index_group_enrollments",
  corpusIndexJurisdictionServing: "corpus_index_jurisdiction_serving",
  corpusIndexProjectionIntents: "corpus_index_projection_intents",
  corpusIndexProjectionStates: "corpus_index_projection_states",
  euCompletionReceipts: "eu_completion_receipts",
  legislationDocuments: "legislation_documents",
  legislationAmendments: "legislation_amendments",
  legislationAmendmentSnapshots: "legislation_amendment_snapshots",
  legislationCorrectionPlaces: "legislation_correction_places",
  legislationCorrigenda: "legislation_corrigenda",
  legislationFacetCounts: "legislation_facet_counts",
  legislationFacetRefreshes: "legislation_facet_refreshes",
  legislationSearchDocuments: "legislation_search_documents",
  legislationSources: "legislation_sources",
  legislationWorkNames: "legislation_work_names",
  legislationWorkIdentifiers: "legislation_work_identifiers",
  softLawDocuments: "soft_law_documents",
  softLawDocumentVersions: "soft_law_document_versions",
  softLawDocumentLocators: "soft_law_document_locators",
  statuteSitemapShards: "statute_sitemap_shards",
} as const;

export type PublicLawRelation =
  | (typeof PUBLIC_LAW_RELATION_BY_SCHEMA_IMPORT)[keyof typeof PUBLIC_LAW_RELATION_BY_SCHEMA_IMPORT]
  | keyof typeof COLLECTION_BODY_COLUMN_GRANTS_BY_RELATION;

/** How this release relates to a column's grant. */
export type PublicLawColumnGrant = "required" | "permitted";

export type PublicLawColumnGrantsByRelation = Readonly<
  Record<string, Readonly<Record<string, PublicLawColumnGrant>>>
>;

/**
 * Expansion release for collection-backed decision bodies. Deploy before
 * granting the narrow attachment view or reading normalized host sections.
 * This release neither grants these columns nor reads them.
 */
export const COLLECTION_BODY_COLUMN_GRANTS_BY_RELATION = {
  case_law_collection_bodies: {
    host_decision_id: "permitted",
    collection_source_id: "permitted",
    collection_document_id: "permitted",
    source_url: "permitted",
    retrieved_at: "permitted",
    detail_raw_s3_key: "permitted",
    detail_raw_content_type: "permitted",
  },
  case_law_published_decisions: {
    normalized_s3_key: "permitted",
  },
} as const satisfies PublicLawColumnGrantsByRelation;

/** Permit typed collection-part projections before their grants and reader land. */
export const COLLECTION_PART_COLUMN_GRANTS_BY_RELATION = {
  case_law_collection_bodies: {
    document_part: "permitted",
    document_body_s3_key: "permitted",
    document_body_sha256: "permitted",
    origin: "permitted",
  },
} as const satisfies PublicLawColumnGrantsByRelation;

/** Permit genuine source observation time before the reader starts selecting it. */
export const COLLECTION_OBSERVATION_COLUMN_GRANTS_BY_RELATION = {
  case_law_published_decisions: { source_observed_at: "permitted" },
} as const satisfies PublicLawColumnGrantsByRelation;

/**
 * Expansion release: permit whether a decision's text may be shown, on both
 * decision views, before a later release grants the column and its reader
 * requires it. This release neither grants the column nor reads it.
 */
export const DECISION_TEXT_AVAILABILITY_COLUMN_GRANTS_BY_RELATION = {
  case_law_published_decisions: { text_withdrawn_at: "permitted" },
  case_law_unredacted_decisions: { text_withdrawn_at: "permitted" },
} as const satisfies PublicLawColumnGrantsByRelation;

/**
 * Expansion release: permit when a legislation version's wording was
 * published before a later release grants the column and its readers return
 * it. This release neither grants the column nor reads it.
 */
export const LEGISLATION_WORDING_PUBLICATION_COLUMN_GRANTS_BY_RELATION = {
  legislation_documents: { wording_publication: "permitted" },
} as const satisfies PublicLawColumnGrantsByRelation;

/**
 * Expansion release: permit what a publisher states about an act's dates and
 * the day its text was seen to change before a later release grants the
 * columns and its readers return them. This release neither grants nor reads
 * them.
 */
export const LEGISLATION_PUBLISHER_DATES_COLUMN_GRANTS_BY_RELATION = {
  legislation_documents: {
    applicability_dates: "permitted",
    validity_end_dates: "permitted",
    text_changed_on: "permitted",
  },
} as const satisfies PublicLawColumnGrantsByRelation;

/**
 * Expansion release: permit an act's corrigenda and corrected places before a
 * later release grants the columns and its readers return them. This release
 * neither grants nor reads them.
 */
export const LEGISLATION_CORRECTIONS_COLUMN_GRANTS_BY_RELATION = {
  legislation_corrigenda: {
    source_id: "permitted",
    eli: "permitted",
    language: "permitted",
    corrigendum: "permitted",
    published_on: "permitted",
    url: "permitted",
    state: "permitted",
    recorded_at: "permitted",
  },
  legislation_correction_places: {
    source_id: "permitted",
    eli: "permitted",
    language: "permitted",
    ordinal: "permitted",
    number_kind: "permitted",
    printed: "permitted",
    words_before: "permitted",
    words_after: "permitted",
    anchor: "permitted",
    corrigendum: "permitted",
    corrected: "permitted",
    corrected_phrase: "permitted",
    other_readings: "permitted",
    read_unit: "permitted",
    read_number: "permitted",
    read_value: "permitted",
  },
} as const satisfies PublicLawColumnGrantsByRelation;

/** The first day a stated version claim needs renewal. */
const LEGISLATION_CLAIM_CUTOFF_COLUMN_GRANTS_BY_RELATION = {
  legislation_documents: { claim_cutoff: "required" },
} as const satisfies PublicLawColumnGrantsByRelation;

/**
 * Expansion release: permit whether a legislation version's text is the
 * binding one before a later release grants the column and its readers return
 * it. This release neither grants the column nor reads it.
 */
export const LEGISLATION_BINDING_STATUS_COLUMN_GRANTS_BY_RELATION = {
  legislation_documents: { binding_status: "permitted" },
} as const satisfies PublicLawColumnGrantsByRelation;

/**
 * Expansion release: permit whether powers and indices were recorded in a
 * legislation version's text before a later release grants the column and its
 * readers return it. This release neither grants the column nor reads it.
 */
export const LEGISLATION_INLINE_SCRIPT_COLUMN_GRANTS_BY_RELATION = {
  legislation_documents: { inline_script_version: "permitted" },
} as const satisfies PublicLawColumnGrantsByRelation;

/**
 * Expansion release: permit when a legislation source was last read before a
 * later release grants the column and its readers return it. This release
 * neither grants the column nor reads it.
 */
export const LEGISLATION_SOURCE_READ_STATE_COLUMN_GRANTS_BY_RELATION = {
  legislation_sources: { last_sync_at: "permitted" },
} as const satisfies PublicLawColumnGrantsByRelation;

/**
 * Expansion release: tolerate these future public census grants without
 * requiring the relation or reading it. Deploy this declaration before the
 * follow-up migration grants the columns and its readers require them.
 */
export const CENSUS_COLUMN_GRANTS_BY_RELATION = {
  case_law_completeness_census: {
    source_id: "permitted",
    slice: "permitted",
    year: "permitted",
    outcome: "permitted",
    scope_status: "permitted",
    publisher_count: "permitted",
    stored_count: "permitted",
    text_count: "permitted",
    observed_at: "permitted",
    expected_slices: "permitted",
    evidence_ref: "permitted",
  },
} as const satisfies PublicLawColumnGrantsByRelation;

/** Readable ingestion state and timing, excluding publication identities and inputs. */
const INGESTION_STATUS_COLUMN_GRANTS_BY_RELATION = {
  case_law_reconciliation_items: {
    source_id: "permitted",
    slice: "permitted",
    revival_count: "permitted",
    status: "permitted",
    attempts: "permitted",
    next_attempt_at: "permitted",
    first_seen_at: "permitted",
    last_attempt_at: "permitted",
    listing_observed_at: "permitted",
  },
  case_law_ingestion_failures: {
    source_id: "permitted",
    created_at: "permitted",
  },
  case_law_ingestion_failure_evidence: {
    source_id: "permitted",
    identity_kind: "permitted",
    observed_at: "permitted",
    created_at: "permitted",
  },
  eu_completion_receipts: {
    source_id: "permitted",
    mode: "permitted",
    parser_version: "permitted",
    status: "permitted",
    target: "permitted",
    attempts: "permitted",
    attempt_state: "permitted",
    systemic_failures: "permitted",
    systemic_progress: "permitted",
    refusal_count: "permitted",
    refusal_progress: "permitted",
    refusal_hold_until: "permitted",
    mirror_waits: "permitted",
    retry_at: "permitted",
    written_at: "permitted",
    written_parser_version: "permitted",
    superseded_at: "permitted",
    created_at: "permitted",
    updated_at: "permitted",
    completed_at: "permitted",
  },
} as const satisfies PublicLawColumnGrantsByRelation;

/**
 * Deploy this expansion before the alias migration, grants and readers.
 * Promote these columns to required in the following release; preceding
 * supported tasks must tolerate the grants throughout the rollover.
 */
export const LEGISLATION_WORK_IDENTIFIER_COLUMN_GRANTS_BY_RELATION = {
  legislation_work_identifiers: {
    source_id: "permitted",
    identifier: "permitted",
    eli: "permitted",
  },
} as const satisfies PublicLawColumnGrantsByRelation;

/**
 * The reviewed doctrine capability, granted by
 * `20261112120000_public_law_reader_citation_doctrine` one release after the
 * map first permitted it.
 */
export const DOCTRINE_COLUMN_GRANTS_BY_RELATION = {
  case_law_citations: {
    citation_key: "permitted",
    doctrinal_treatment: "permitted",
  },
  case_law_citation_doctrine_reviews: {
    citing_decision_id: "permitted",
    citation_key: "permitted",
    doctrinal_treatment: "permitted",
    evidence_quote: "permitted",
  },
} as const satisfies PublicLawColumnGrantsByRelation;

/**
 * A source's publisher-total read times. Declared here one release before
 * any migration grants them; until then the coverage read takes them from
 * the attempts function. A later release grants them, marks them required
 * and reads them directly.
 */
export const CASE_LAW_SOURCE_READ_STATE_COLUMN_GRANTS_BY_RELATION = {
  case_law_sources: {
    reported_total_read_at: "permitted",
    reported_total_unreadable_since: "permitted",
  },
} as const satisfies PublicLawColumnGrantsByRelation;

// The column grant follows once deployed readers accept these columns.
export const CASE_LAW_MASSIME_COLUMN_GRANTS_BY_RELATION = {
  case_law_decision_massime: {
    decision_id: "permitted",
    massima_id: "permitted",
    payload: "permitted",
  },
} as const satisfies PublicLawColumnGrantsByRelation;

/**
 * Expansion release: permit the slugs a decision held before its current one,
 * before a later release creates and grants the relation and the slug read
 * requires it. This release neither grants the columns nor reads them.
 */
export const CASE_LAW_RETIRED_SLUG_COLUMN_GRANTS_BY_RELATION = {
  case_law_decision_retired_slugs: {
    slug: "permitted",
    decision_id: "permitted",
  },
} as const satisfies PublicLawColumnGrantsByRelation;

/**
 * A court's own legal sentences and keywords for a decision, permitted by the
 * release before the one that creates, grants and requires the view.
 */
export const CASE_LAW_COURT_SENTENCES_COLUMN_GRANTS_BY_RELATION = {
  case_law_court_sentences: {
    host_decision_id: "permitted",
    source_id: "permitted",
    source_document_id: "permitted",
    source_url: "permitted",
    retrieved_at: "permitted",
    sentences: "permitted",
    keywords: "permitted",
  },
} as const satisfies PublicLawColumnGrantsByRelation;

export const CITATION_POLARITY_EVIDENCE_COLUMN_GRANTS_BY_RELATION = {
  case_law_citations: {
    polarity_rule_id: "permitted",
    polarity_source: "permitted",
    polarity_classifier_version: "permitted",
    polarity_evidence_windows: "permitted",
    cited_part: "permitted",
  },
} as const satisfies PublicLawColumnGrantsByRelation;

const PROVISION_LINK_STATUS_GRANT = "permitted";

/** Columns the provision link status capability requires after its grants land. */
export const PROVISION_LINK_STATUS_COLUMN_GRANTS_BY_RELATION = {
  case_law_provision_citations: {
    span_role: PROVISION_LINK_STATUS_GRANT,
    print_piece_id: PROVISION_LINK_STATUS_GRANT,
    print_start: PROVISION_LINK_STATUS_GRANT,
    print_end: PROVISION_LINK_STATUS_GRANT,
    print_text: PROVISION_LINK_STATUS_GRANT,
    name_piece_id: PROVISION_LINK_STATUS_GRANT,
    name_start: PROVISION_LINK_STATUS_GRANT,
    name_end: PROVISION_LINK_STATUS_GRANT,
    name_text: PROVISION_LINK_STATUS_GRANT,
    selection: PROVISION_LINK_STATUS_GRANT,
    printed_work_identifier: PROVISION_LINK_STATUS_GRANT,
    target_document_id: PROVISION_LINK_STATUS_GRANT,
    target_status: PROVISION_LINK_STATUS_GRANT,
  },
  case_law_provision_extraction_revisions: {
    jurisdiction: PROVISION_LINK_STATUS_GRANT,
    min_current_revision: PROVISION_LINK_STATUS_GRANT,
  },
  case_law_provision_extraction_revisions_registry: {
    jurisdiction: PROVISION_LINK_STATUS_GRANT,
    revision: PROVISION_LINK_STATUS_GRANT,
  },
  case_law_provision_extractions: {
    decision_id: PROVISION_LINK_STATUS_GRANT,
    desired_input_digest: PROVISION_LINK_STATUS_GRANT,
    pending_since: PROVISION_LINK_STATUS_GRANT,
    work_status: PROVISION_LINK_STATUS_GRANT,
    generation: PROVISION_LINK_STATUS_GRANT,
    outcome: PROVISION_LINK_STATUS_GRANT,
    published_input_digest: PROVISION_LINK_STATUS_GRANT,
    published_jurisdiction: PROVISION_LINK_STATUS_GRANT,
    published_revision: PROVISION_LINK_STATUS_GRANT,
    published_projection_digest: PROVISION_LINK_STATUS_GRANT,
    payload_class: PROVISION_LINK_STATUS_GRANT,
    payload_class_input_digest: PROVISION_LINK_STATUS_GRANT,
  },
} as const satisfies PublicLawColumnGrantsByRelation;

/**
 * Each column declares how this release relates to its grant:
 *
 * - `required`: this release reads the column, so a role that cannot read it
 *   cannot serve. A missing grant fails the attestation.
 * - `permitted`: this release can use it when granted, but also serves
 *   without it. The role may hold the grant or not.
 *
 * The attestation holds the role to `required ⊆ grants ⊆ required ∪
 * permitted`, column by column; a table-wide grant is refused outright.
 *
 * Both bounds come from the running release's own map, and a release cannot
 * know a column a later map adds: it reads any grant outside its map as
 * over-privilege. The provision link status columns are `permitted` during
 * the expand phase. The read checks for the complete capability grant and
 * falls back until a follow-up grant migration lands. Deploy this expansion
 * release before applying that migration, so running readers accept it.
 * Giving a grant up runs the other way: drop the read and mark the column
 * `permitted` first, revoke in a later release, so both releases serve while
 * the two steps are apart.
 */
const CASE_LAW_DECISION_INITIAL_VIEW_COLUMN_GRANTS = {
  id: "required",
  source_id: "required",
  case_number: "required",
  case_number_type: "required",
  slug: "required",
  ecli: "required",
  citation_key: "required",
  // Granted a release after the column (expand first); the read probes
  // for the grant and falls back to the spellings without it.
  docket_family_key: "permitted",
  court: "required",
  court_id: "required",
  country: "required",
  language: "required",
  language_group_key: "required",
  decision_date: "required",
  decision_type: "required",
  fulltext: "required",
  sections: "required",
  document_ast: "required",
  analysis: "required",
  source_url: "required",
  document_url: "required",
  metadata: "required",
  redacted_at: "required",
  citation_authority: "required",
  citation_count: "required",
  text_s3_key: "required",
  ast_s3_key: "required",
  content_hash: "required",
  // The reader retains this grant until the column is dropped in the next release.
  indexed_hash: "permitted",
  created_at: "required",
  updated_at: "required",
} as const;

// Permitted ahead of its migration: runtime attestation accepts the grant,
// but generators must not grant a column the migrated views do not contain.
const CASE_LAW_DECISION_PENDING_VIEW_COLUMN_GRANTS = {
  text_state: "permitted",
} as const;

// The same, on the published view alone.
const PUBLISHED_DECISION_PENDING_VIEW_COLUMN_GRANTS = {
  // When a decision's content last changed, for the sitemap. This release
  // does not read it.
  content_changed_at: "permitted",
} as const;

/**
 * The decision view columns no migration grants yet. A grant generator leaves
 * them out, and so does every harness that mirrors the migrations.
 */
export const CASE_LAW_DECISION_PENDING_VIEW_COLUMNS: ReadonlySet<string> =
  new Set([
    ...Object.keys(CASE_LAW_DECISION_PENDING_VIEW_COLUMN_GRANTS),
    ...Object.keys(PUBLISHED_DECISION_PENDING_VIEW_COLUMN_GRANTS),
  ]);

const CASE_LAW_DECISION_LATER_VIEW_COLUMN_GRANTS = {
  extraction_warnings: "required",
} as const;

const CASE_LAW_DECISION_LISTING_VIEW_COLUMN_GRANTS = {
  // The listing walk narrows to the listing indexes by it.
  source_redistribution: "required",
} as const;

const CASE_LAW_DECISION_TEXT_AVAILABILITY_VIEW_COLUMN_GRANTS = {
  // Whether a published decision's text may be shown at all.
  text_withdrawn_at: "required",
} as const;

const CASE_LAW_DECISION_VIEW_COLUMN_GRANTS = {
  ...CASE_LAW_DECISION_INITIAL_VIEW_COLUMN_GRANTS,
  ...CASE_LAW_DECISION_PENDING_VIEW_COLUMN_GRANTS,
  ...CASE_LAW_DECISION_LATER_VIEW_COLUMN_GRANTS,
  ...CASE_LAW_DECISION_LISTING_VIEW_COLUMN_GRANTS,
  ...CASE_LAW_DECISION_TEXT_AVAILABILITY_VIEW_COLUMN_GRANTS,
} as const;

export const CASE_LAW_DECISION_VIEWS = [
  PUBLIC_LAW_RELATION_BY_SCHEMA_IMPORT.publishedCaseLawDecisions,
  PUBLIC_LAW_RELATION_BY_SCHEMA_IMPORT.unredactedCaseLawDecisions,
] as const;

/** Subject resolution and publication reads require the paired decision views. */
const CASE_LAW_DECISION_INITIAL_VIEW_SELECT_GRANTS_BY_ROLE = {
  stella_public_law_reader: {
    kind: "columns",
    columns: CASE_LAW_DECISION_INITIAL_VIEW_COLUMN_GRANTS,
  },
  stella_caselaw_reader: { kind: "table" },
  stella: { kind: "table" },
  stella_ingestion: { kind: "table" },
} as const;

export const CASE_LAW_DECISION_VIEW_SELECT_GRANTS_BY_STAGE = {
  initial: CASE_LAW_DECISION_INITIAL_VIEW_SELECT_GRANTS_BY_ROLE,
  later: {
    ...CASE_LAW_DECISION_INITIAL_VIEW_SELECT_GRANTS_BY_ROLE,
    stella_public_law_reader: {
      kind: "columns",
      columns: {
        ...CASE_LAW_DECISION_INITIAL_VIEW_COLUMN_GRANTS,
        ...CASE_LAW_DECISION_LATER_VIEW_COLUMN_GRANTS,
      },
    },
  },
  listing: {
    ...CASE_LAW_DECISION_INITIAL_VIEW_SELECT_GRANTS_BY_ROLE,
    stella_public_law_reader: {
      kind: "columns",
      columns: {
        ...CASE_LAW_DECISION_INITIAL_VIEW_COLUMN_GRANTS,
        ...CASE_LAW_DECISION_LATER_VIEW_COLUMN_GRANTS,
        ...CASE_LAW_DECISION_LISTING_VIEW_COLUMN_GRANTS,
      },
    },
  },
  textAvailability: {
    ...CASE_LAW_DECISION_INITIAL_VIEW_SELECT_GRANTS_BY_ROLE,
    stella_public_law_reader: {
      kind: "columns",
      columns: {
        ...CASE_LAW_DECISION_INITIAL_VIEW_COLUMN_GRANTS,
        ...CASE_LAW_DECISION_LATER_VIEW_COLUMN_GRANTS,
        ...CASE_LAW_DECISION_LISTING_VIEW_COLUMN_GRANTS,
        ...CASE_LAW_DECISION_TEXT_AVAILABILITY_VIEW_COLUMN_GRANTS,
      },
    },
  },
} as const;

type DecisionViewGrantStage =
  keyof typeof CASE_LAW_DECISION_VIEW_SELECT_GRANTS_BY_STAGE;
type DecisionViewGrantRole =
  keyof (typeof CASE_LAW_DECISION_VIEW_SELECT_GRANTS_BY_STAGE)[DecisionViewGrantStage];
type DecisionViewGrant =
  (typeof CASE_LAW_DECISION_VIEW_SELECT_GRANTS_BY_STAGE)[DecisionViewGrantStage][DecisionViewGrantRole];
const decisionViewSelection = (grant: DecisionViewGrant): string => {
  switch (grant.kind) {
    case "columns":
      return `SELECT (${Object.keys(grant.columns)
        .map((column) => `"${column}"`)
        .join(", ")})`;
    case "table":
      return "SELECT";
    default:
      grant satisfies never;
      return panic("Unhandled decision view grant kind");
  }
};

const renderDecisionViewGrant = (role: string, grant: DecisionViewGrant) =>
  `GRANT ${decisionViewSelection(grant)} ON TABLE ${CASE_LAW_DECISION_VIEWS.map((relation) => `"${relation}"`).join(", ")} TO "${role}"`;

export const caseLawDecisionViewGrantStatement = (
  stage: DecisionViewGrantStage,
  role: DecisionViewGrantRole,
) =>
  renderDecisionViewGrant(
    role,
    CASE_LAW_DECISION_VIEW_SELECT_GRANTS_BY_STAGE[stage][role],
  );

export const caseLawDecisionViewGrantStatements = (
  stage: DecisionViewGrantStage,
) =>
  Object.entries(CASE_LAW_DECISION_VIEW_SELECT_GRANTS_BY_STAGE[stage]).map(
    ([role, grant]) => renderDecisionViewGrant(role, grant),
  );

export const PUBLIC_LAW_COLUMN_GRANTS_BY_RELATION = {
  case_law_withdrawal_status: {
    decision_id: "required",
    status: "required",
    withdrawn_at: "required",
  },
  case_law_visibility_revision: {
    id: "permitted",
    revision: "permitted",
  },
  ...CENSUS_COLUMN_GRANTS_BY_RELATION,
  ...INGESTION_STATUS_COLUMN_GRANTS_BY_RELATION,
  ...REVIEW_COLUMN_GRANTS_BY_RELATION,
  ...LEGISLATION_WORK_IDENTIFIER_COLUMN_GRANTS_BY_RELATION,
  case_law_citation_doctrine_reviews:
    DOCTRINE_COLUMN_GRANTS_BY_RELATION.case_law_citation_doctrine_reviews,
  case_law_decision_reviews: {
    reviewing_decision_id: "required",
    reviewed_decision_id: "required",
    reviewed_case_number: "required",
    reviewed_citation_key: "required",
    reviewed_docket_family_key: "required",
    reviewed_court: "required",
    reviewed_decision_date: "required",
    reviewed_sheet_number: "required",
    outcome: "required",
    source: "required",
    evidence_classification: "required",
    parser_version: "required",
  },
  case_law_citations: {
    ...DOCTRINE_COLUMN_GRANTS_BY_RELATION.case_law_citations,
    ...CITATION_POLARITY_EVIDENCE_COLUMN_GRANTS_BY_RELATION.case_law_citations,
    id: "required",
    citing_decision_id: "required",
    cited_decision_id: "required",
    citation_text: "required",
    kind: "required",
    section_index: "required",
    polarity: "required",
  },
  // The denial list a corpus read consults before it serves a packed
  // member. The address is the whole of the question; who was erased, why and
  // which pack owes the rewrite stay on the owning service side.
  case_law_corpus_tombstones: {
    location: "required",
  },
  // The keyed rank lookup in public case-law search and citation scoring.
  case_law_court_directory_ranks: {
    country: "required",
    court_id: "required",
    tier: "required",
    weight: "required",
  },
  // The court registry the public ranking and court chips read. The row id
  // and its creation time are bookkeeping.
  case_law_court_weights: {
    country: "required",
    court_pattern: "required",
    instance: "required",
    tier: "required",
    tier_label: "required",
    weight: "required",
  },
  // Publisher-reported slice totals aggregated into the public coverage page.
  case_law_coverage_slices: {
    source_id: "required",
    slice: "required",
    reported: "required",
    collected: "required",
    checked_at: "required",
  },
  // Where a retired decision's canonical copy is; the public gate follows it.
  case_law_decision_aliases: {
    retired_decision_id: "required",
    canonical_decision_id: "required",
  },
  // Where an earlier document's anchor went; the redirect read answers from it.
  case_law_decision_anchor_redirects: {
    decision_id: "required",
    from_anchor: "required",
    to_anchor: "required",
  },
  case_law_decision_identifiers: {
    decision_id: "required",
    type: "required",
    value: "required",
    normalized_value: "required",
    created_at: "required",
  },
  ...CASE_LAW_MASSIME_COLUMN_GRANTS_BY_RELATION,
  ...CASE_LAW_RETIRED_SLUG_COLUMN_GRANTS_BY_RELATION,
  // The judges a decision names. `name_key` is the roster join and is not
  // read by the projection, which renders the printed name.
  case_law_decision_judges: {
    decision_id: "required",
    judge_id: "required",
    name_as_printed: "required",
    name_key: "permitted",
    role: "required",
    position: "required",
  },
  [CASE_LAW_DECISION_VIEWS[0]]: {
    ...CASE_LAW_DECISION_VIEW_COLUMN_GRANTS,
    ...DECISION_TEXT_AVAILABILITY_COLUMN_GRANTS_BY_RELATION.case_law_published_decisions,
    ...REVIEW_VERSION_COLUMN_GRANTS_BY_RELATION.case_law_published_decisions,
    normalized_s3_key: "required",
    source_observed_at: "required",
    ...PUBLISHED_DECISION_PENDING_VIEW_COLUMN_GRANTS,
  },
  [CASE_LAW_DECISION_VIEWS[1]]: {
    ...CASE_LAW_DECISION_VIEW_COLUMN_GRANTS,
    ...DECISION_TEXT_AVAILABILITY_COLUMN_GRANTS_BY_RELATION.case_law_unredacted_decisions,
  },
  case_law_collection_bodies: {
    host_decision_id: "required",
    collection_source_id: "required",
    collection_document_id: "required",
    source_url: "required",
    retrieved_at: "required",
    detail_raw_s3_key: "required",
    detail_raw_content_type: "required",
    document_part: "required",
    document_body_s3_key: "required",
    document_body_sha256: "required",
    origin: "required",
  } satisfies Record<
    | keyof typeof COLLECTION_BODY_COLUMN_GRANTS_BY_RELATION.case_law_collection_bodies
    | keyof typeof COLLECTION_PART_COLUMN_GRANTS_BY_RELATION.case_law_collection_bodies,
    "required"
  >,
  case_law_court_sentences: {
    host_decision_id: "required",
    source_id: "required",
    source_document_id: "required",
    source_url: "required",
    retrieved_at: "required",
    sentences: "required",
    keywords: "required",
  } satisfies Record<
    keyof typeof CASE_LAW_COURT_SENTENCES_COLUMN_GRANTS_BY_RELATION.case_law_court_sentences,
    "required"
  >,
  case_law_decision_citation_stats: {
    decision_id: "required",
    direction: "required",
    related_year: "required",
    related_country: "required",
    related_source_id: "required",
    polarity: "required",
    count: "required",
  },
  case_law_decision_citation_stats_state: {
    decision_id: "required",
    status: "required",
  },
  // The text-search configuration a language's query is parsed with. It is
  // read from the database whose search documents it has to match.
  case_law_fts_configs: {
    language: "required",
    regconfig: "required",
    use_unaccent: "required",
  },
  // Only what a portrait is served from. The roster's own fields (name, term
  // dates, where the row was read) are not part of a decision's projection.
  case_law_judges: {
    id: "required",
    portrait_s3_key: "required",
    portrait_attribution: "required",
    portrait_content_type: "required",
  },
  case_law_provision_citations: {
    decision_id: "required",
    jurisdiction: "required",
    work_identifier: "required",
    work_number: "required",
    eu_work_number: "required",
    eu_work_year: "required",
    work_year: "required",
    work_collection: "required",
    work_eli: "required",
    unit: "required",
    section: "required",
    section_suffix: "required",
    subsection: "required",
    letter: "required",
    point: "required",
    sentence: "required",
    open_ended: "required",
    anchor: "required",
    applied_version_basis: "required",
    applied_version_date: "required",
    applied_version_date_relation: "required",
    applied_version_amendment_work_identifier: "required",
    applied_version_expression_date: "required",
    applied_version_expression_eli: "required",
    version_evidence_start: "required",
    version_evidence_end: "required",
    version_evidence_kind: "required",
    version_valid_from: "required",
    decision_date: "required",
    sentence_text: "required",
    span_start: "required",
    span_end: "required",
    work_source: "required",
    confidence: "required",
    ...PROVISION_LINK_STATUS_COLUMN_GRANTS_BY_RELATION.case_law_provision_citations,
  },
  case_law_provision_extraction_revisions: {
    ...PROVISION_LINK_STATUS_COLUMN_GRANTS_BY_RELATION.case_law_provision_extraction_revisions,
  },
  case_law_provision_extraction_revisions_registry: {
    ...PROVISION_LINK_STATUS_COLUMN_GRANTS_BY_RELATION.case_law_provision_extraction_revisions_registry,
  },
  case_law_provision_extractions: {
    ...PROVISION_LINK_STATUS_COLUMN_GRANTS_BY_RELATION.case_law_provision_extractions,
  },
  // What a search matches, ranks and cuts its headline from. The stored
  // title, the preview generation and the refresh time serve the indexer.
  case_law_search_documents: {
    decision_id: "required",
    language: "required",
    regconfig: "required",
    tsv: "required",
    searchable_text: "required",
  },
  // The shards the public sitemap index lists. A file's read looks up its
  // range and refuses one whose count outgrew what a read may serve.
  case_law_sitemap_shards: {
    country: "required",
    year: "required",
    month: "required",
    bucket: "required",
    last_modified_at: "required",
    total: "required",
    range_start_date: "required",
    range_start_id: "required",
    range_end_date: "required",
    range_end_id: "required",
  },
  // A shard's file rendered ahead of its read, served while the state it was
  // rendered for is the listed shard's. When it was rendered stays on the
  // owner's side.
  case_law_sitemap_shard_files: {
    country: "required",
    year: "required",
    month: "required",
    bucket: "required",
    total: "required",
    last_modified_at: "required",
    range_start_date: "required",
    range_start_id: "required",
    range_end_date: "required",
    range_end_id: "required",
    body_format: "required",
    body: "required",
  },
  // The months a write changed that no recount has followed yet: a file of
  // such a month is not served. Which transaction logged a row stays on the
  // owner's side.
  case_law_sitemap_changes: {
    country: "required",
    year: "required",
    month: "required",
  },
  case_law_source_arrivals: {
    source_id: "required",
    added_last_week: "required",
    counted_at: "required",
  },
  case_law_completeness_census: Object.fromEntries(
    Object.keys(
      CENSUS_COLUMN_GRANTS_BY_RELATION.case_law_completeness_census,
    ).map((column) => [column, "required"] as const),
  ),
  legislation_facet_refreshes: {
    singleton: "required",
    refreshed_at: "required",
  },
  legislation_facet_counts: {
    country: "required",
    source_id: "required",
    document_type: "required",
    works: "required",
  },
  case_law_browse_facet_counts: {
    kind: "required",
    country: "required",
    source_id: "required",
    value: "required",
    total: "required",
  },
  case_law_population_projections: {
    source_id: "required",
    country: "required",
    court: "required",
    created_at: "required",
    updated_at: "required",
    publication: "required",
  },
  case_law_population_counts_live: {
    kind: "required",
    country: "required",
    source_id: "required",
    value: "required",
    total: "required",
  },
  case_law_population_deltas: {
    id: "required",
    kind: "required",
    country: "required",
    source_id: "required",
    value: "required",
    delta: "required",
  },
  case_law_population_counts: {
    kind: "required",
    country: "required",
    source_id: "required",
    value: "required",
    total: "required",
  },
  case_law_calendar_counts_live: {
    country: "permitted",
    court: "permitted",
    granularity: "permitted",
    period: "permitted",
    source_id: "permitted",
    total: "permitted",
  },
  case_law_calendar_deltas: {
    id: "permitted",
    country: "permitted",
    court: "permitted",
    granularity: "permitted",
    period: "permitted",
    source_id: "permitted",
    delta: "permitted",
  },
  case_law_calendar_counts: {
    country: "permitted",
    court: "permitted",
    granularity: "permitted",
    period: "permitted",
    source_id: "permitted",
    total: "permitted",
  },
  case_law_statute_citation_counts: {
    source_id: "required",
    jurisdiction: "required",
    work_eli: "required",
    target_type: "required",
    anchor: "required",
    decision_count: "required",
    updated_at: "required",
  },
  case_law_statute_citation_count_state: {
    key: "required",
    status: "required",
    updated_at: "required",
  },
  // The feed's public identity, its redistribution terms, and the coverage
  // bookkeeping the public coverage page states. The cursor, the lease, the
  // observation orders and the source's own configuration stay on the
  // ingestion side: they are how the crawl works, not what the corpus holds.
  case_law_sources: {
    id: "required",
    name: "required",
    adapter_key: "required",
    descriptor: "required",
    decision_identifier_backfill_version: "required",
    enabled: "required",
    last_sync_at: "required",
    reported_total: "required",
    reported_total_as_of: "required",
    reported_total_origin: "required",
    // Since when the publisher's total cannot be read; the error tag is not.
    ...CASE_LAW_SOURCE_READ_STATE_COLUMN_GRANTS_BY_RELATION.case_law_sources,
    stored_total: "required",
    stored_total_as_of: "required",
    import_snapshot_date: "required",
  },
  corpus_index_generations: {
    family: "required",
    generation: "required",
    cluster: "required",
    manifest_digest: "required",
    status: "required",
  },
  // Whether a serving group under its own contract is ready to be read: the
  // bound digest and the readiness. The physical id and the timestamps are
  // operator bookkeeping.
  corpus_index_group_enrollments: {
    family: "required",
    generation: "required",
    index_group: "required",
    effective_digest: "required",
    provisioning_status: "required",
  },
  // Which generation answers a jurisdiction the serving generation no longer
  // holds: the row the acceptance of every indexed hit follows.
  corpus_index_jurisdiction_serving: {
    family: "required",
    jurisdiction: "required",
    generation: "required",
  },
  // Exactly what deciding "this generation holds this decision now" reads.
  // The revision joins its physical passage count; work schedules and failure
  // details stay on the owning service side.
  corpus_index_projection_states: {
    family: "required",
    generation: "required",
    entity_id: "required",
    desired_action: "required",
    desired_epoch: "required",
    desired_fingerprint: "required",
    desired_index_id: "required",
    applied_action: "required",
    applied_epoch: "required",
    applied_revision: "required",
    applied_fingerprint: "required",
    applied_index_id: "required",
  },
  // Exact physical count of the applied revision, needed for pagination exclusions.
  corpus_index_projection_intents: {
    id: "required",
    expected_document_count: "required",
  },
  legislation_documents: {
    ...LEGISLATION_BINDING_STATUS_COLUMN_GRANTS_BY_RELATION.legislation_documents,
    ...LEGISLATION_CLAIM_CUTOFF_COLUMN_GRANTS_BY_RELATION.legislation_documents,
    ...LEGISLATION_INLINE_SCRIPT_COLUMN_GRANTS_BY_RELATION.legislation_documents,
    ...LEGISLATION_PUBLISHER_DATES_COLUMN_GRANTS_BY_RELATION.legislation_documents,
    ...LEGISLATION_WORDING_PUBLICATION_COLUMN_GRANTS_BY_RELATION.legislation_documents,
    id: "required",
    source_id: "required",
    eli: "required",
    slug: "required",
    title: "required",
    country: "required",
    language: "required",
    document_type: "required",
    status: "required",
    effective_date: "required",
    version_valid_from: "required",
    version_valid_to: "required",
    expression_kind: "required",
    window_disposition: "required",
    window_disposition_basis: "required",
    // What a consolidation changed against the one before it, served only
    // while the row's payload revision is the one it was computed from.
    change_summary: "required",
    payload_revision: "required",
    fulltext: "required",
    sections: "required",
    document_ast: "required",
    source_url: "required",
    document_url: "required",
    citation_authority: "required",
    text_s3_key: "required",
    ast_s3_key: "required",
    content_hash: "required",
    // The reader retains this grant until the column is dropped in the next release.
    indexed_hash: "permitted",
    created_at: "required",
    updated_at: "required",
  },
  // The legislation twin of the case-law search document. `retry_after` is
  // the eligibility a search filters on: a document whose indexing is still
  // being retried is not offered yet.
  legislation_search_documents: {
    document_id: "required",
    language: "required",
    regconfig: "required",
    tsv: "required",
    searchable_text: "required",
    retry_after: "required",
  },
  statute_sitemap_shards: {
    country: "required",
    bucket: "required",
    lastmod: "required",
    total: "required",
    body: "required",
    body_format: "required",
    rendered_at: "required",
  },
  // Expand phase: readers tolerate the grants while reads still fall back
  // when the relations have not reached a deployment yet.
  legislation_amendment_snapshots: {
    source_id: "permitted",
    target_eli: "permitted",
    language: "permitted",
    observed_at: "permitted",
    coverage: "permitted",
  },
  legislation_amendments: {
    source_id: "permitted",
    target_eli: "permitted",
    language: "permitted",
    publisher_id: "permitted",
    amending_eli: "permitted",
    amending_title: "permitted",
    amending_anchor: "permitted",
    affected_anchor: "permitted",
    change_kind: "permitted",
    effective_type: "permitted",
    effective_date: "permitted",
    effective_text: "permitted",
    publisher_instruction: "permitted",
    effect_details: "required",
    observations: "required",
  },
  legislation_sources: {
    id: "required",
    descriptor: "required",
    ...LEGISLATION_SOURCE_READ_STATE_COLUMN_GRANTS_BY_RELATION.legislation_sources,
  },
  ...LEGISLATION_CORRECTIONS_COLUMN_GRANTS_BY_RELATION,
  legislation_work_identifiers: {
    source_id: "required",
    identifier: "required",
    eli: "required",
  },
  // Guidance as served; raw payloads, identity keys and run state stay with
  // ingestion, and `soft_law_sources` is not readable at all.
  soft_law_documents: {
    id: "required",
    jurisdiction: "required",
    authority: "required",
    kind: "required",
    title: "required",
    stated_reference: "required",
    issued_on: "required",
    listing_state: "required",
    validity_state: "required",
    validity_basis: "required",
  },
  soft_law_document_versions: {
    document_id: "required",
    metadata: "required",
    extracted_text: "required",
    extraction_quality: "required",
    observed_to: "required",
  },
  soft_law_document_locators: {
    document_id: "required",
    url: "required",
    state: "required",
    last_seen_at: "required",
  },
  // The name lookup a legislation search places named acts first by: the
  // match keys and what they point at, not the names' text.
  legislation_work_names: {
    document_id: "required",
    country: "required",
    derivation: "required",
    cited_key: "required",
    match_key: "required",
  },
} as const satisfies Record<
  PublicLawRelation,
  Readonly<Record<string, PublicLawColumnGrant>>
>;

export type PublicLawColumnPair = {
  relation: string;
  column: string;
  grant: PublicLawColumnGrant;
};

/**
 * Flatten a grant map into one entry per column, tag included. Every column
 * the reader role may hold is here; migrations grant within this set, and the
 * `required` subset is what they must grant and a release cannot serve
 * without.
 */
export const publicLawColumnPairs = (
  grants: PublicLawColumnGrantsByRelation,
): PublicLawColumnPair[] =>
  Object.entries(grants).flatMap(([relation, columns]) =>
    Object.entries(columns).map(([column, grant]) => ({
      relation,
      column,
      grant,
    })),
  );

/**
 * The corpus relations retained for the legacy reader's bounded rollout. Its
 * decisions come through the views only; the base table is closed to it.
 */
export const ROLLOUT_CASE_LAW_WHOLE_RELATIONS = [
  "case_law_citations",
  ...CASE_LAW_DECISION_VIEWS,
  "case_law_provision_citations",
] as const;
export const ROLLOUT_CASE_LAW_SOURCE_RELATION = "case_law_sources";
export const ROLLOUT_CASE_LAW_SOURCE_COLUMNS = [
  "id",
  "name",
  "adapter_key",
  "descriptor",
] as const;
export const ROLLOUT_CASE_LAW_RELATIONS = [
  "case_law_citations",
  "case_law_provision_citations",
  ROLLOUT_CASE_LAW_SOURCE_RELATION,
] as const;
