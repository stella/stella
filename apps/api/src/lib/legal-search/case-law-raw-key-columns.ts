import { IMPORT_SOURCE_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";

import {
  caseLawDecisionSourceIdentities,
  caseLawDecisionSupplements,
  caseLawHeldDecisionAttachments,
} from "@/api/db/schema";

/**
 * Every place a case-law row can hold the address of a raw object, and what
 * the sweep of the older, source-wide layout does about each. A test reads
 * the schema and fails for a column that may hold one and is not listed.
 */

/**
 * The tables whose rows join a publisher document to a decision. `payload`
 * addresses the document as its publisher served it, which may name files;
 * `body` the text built from it, which names none.
 */
export const CASE_LAW_DOCUMENT_ROWS = [
  {
    holder: "identity",
    table: caseLawDecisionSourceIdentities,
    decisionId: caseLawDecisionSourceIdentities.decisionId,
    payload: caseLawDecisionSourceIdentities.sourceRawS3Key,
    body: null,
  },
  {
    holder: "supplement",
    table: caseLawDecisionSupplements,
    decisionId: caseLawDecisionSupplements.decisionId,
    payload: caseLawDecisionSupplements.sourceRawS3Key,
    body: null,
  },
  {
    holder: "attachment",
    table: caseLawHeldDecisionAttachments,
    decisionId: caseLawHeldDecisionAttachments.hostDecisionId,
    payload: caseLawHeldDecisionAttachments.sourceRawS3Key,
    body: caseLawHeldDecisionAttachments.documentBodyS3Key,
  },
] as const;

/**
 * Sources whose packed payloads name no files: the bulk load is the only
 * writer of a packed payload, and it refuses a record with files beside its
 * envelope (`plannedRaw` in `plan-bulk-decision.ts`).
 */
export const PACKED_WITHOUT_FILES_ADAPTER_KEYS = [
  IMPORT_SOURCE_KEYS.COURTLISTENER,
] as const;

type RawKeyColumn =
  | {
      type: "asked";
      /** The sweep refuses for a key of the older layout here. */
      by: "key";
      /** Opened for the files it names, or why that is not needed. */
      payload: "opened" | { notOpened: string };
    }
  /** The column holds the payload itself, read for the files it names. */
  | { type: "asked"; by: "content" }
  /** Any row of the source refuses: what it addresses is not read. */
  | { type: "asked"; by: "row" }
  | { type: "exempt"; reason: string };

export const isPackedWithoutFiles = (adapterKey: string): boolean =>
  PACKED_WITHOUT_FILES_ADAPTER_KEYS.some((key) => key === adapterKey);

const KEY_AND_PAYLOAD = {
  type: "asked",
  by: "key",
  payload: "opened",
} as const;
const exempt = <const Reason extends string>(reason: Reason) =>
  ({ type: "exempt", reason }) as const;

const CORPUS_KEY = exempt(
  "Addresses a text, sections, AST or pack object of the corpus, never a raw one.",
);
const DOMAIN_KEY = exempt("A key of the domain, not an address in the store.");
const DERIVED_JSON = exempt(
  "Derived data, settings or counts; no writer puts an address in it.",
);
const LISTING_JSON = exempt(
  "A publisher's listing record as it was read, before anything is stored for it.",
);
const REPLAY_KEY = exempt(
  "Compared with the decision's own pointer, never read from; a moved pointer supersedes it (background-replay-runner.ts).",
);

export const CASE_LAW_RAW_KEY_COLUMNS = {
  "case_law_decisions.source_raw_s3_key": KEY_AND_PAYLOAD,
  "case_law_decisions.source_raw": { type: "asked", by: "content" },
  "case_law_decisions.parsed_source_raw_s3_key": {
    type: "asked",
    by: "key",
    payload: {
      notOpened:
        "States which payload was parsed; nothing reads the object by it.",
    },
  },
  "case_law_decision_source_identities.source_raw_s3_key": KEY_AND_PAYLOAD,
  "case_law_decision_supplements.source_raw_s3_key": KEY_AND_PAYLOAD,
  "case_law_held_decision_attachments.source_raw_s3_key": KEY_AND_PAYLOAD,
  "case_law_held_decision_attachments.document_body_s3_key": {
    type: "asked",
    by: "key",
    payload: {
      notOpened: "A document body, which has no field that names a file.",
    },
  },
  "case_law_isir_attachment_raw.raw_key": {
    type: "asked",
    by: "key",
    payload: {
      notOpened:
        "Recorded to be deleted; nothing reads the object by it, and its source stores no publisher files.",
    },
  },
  // The saved states themselves are objects in the store, where no schema
  // shows that each holds a former row with both its keys and its payload.
  "case_law_saved_states.save_key": { type: "asked", by: "row" },

  "case_law_reread_items.prior_state": exempt(
    "A reread runs only where both keys are the decision's own (reread-run.ts), on a source whose envelopes name no files.",
  ),
  "case_law_replay_batches.source_raw_s3_key": REPLAY_KEY,
  "case_law_replay_blocked.source_raw_s3_key": REPLAY_KEY,
  "case_law_replay_blocked.detail": exempt("A message for an operator."),
  "case_law_index_jobs.detail": exempt("A message for an operator."),
  "eu_completion_receipts.detail": exempt("A message for an operator."),
  "eu_completion_receipts.payload": exempt(
    "A candidate with files is refused before it is recorded (eu-completion-runner.ts).",
  ),
  "case_law_ingestion_failure_evidence.payload": exempt(
    "A retry takes files only from the record itself and holds one that lacks them (failure-evidence-retry-input.ts).",
  ),
  "case_law_dropped_copies.address": exempt(
    "A copy nothing names any longer, kept to be deleted.",
  ),
  "case_law_isir_attachment_raw_scans.after_key": exempt(
    "Where a listing resumes; the object is not read.",
  ),

  "case_law_decisions.text_s3_key": CORPUS_KEY,
  "case_law_decisions.normalized_s3_key": CORPUS_KEY,
  "case_law_decisions.ast_s3_key": CORPUS_KEY,
  "case_law_corpus_upload_intents.text_s3_key": CORPUS_KEY,
  "case_law_corpus_upload_intents.normalized_s3_key": CORPUS_KEY,
  "case_law_corpus_upload_intents.ast_s3_key": CORPUS_KEY,
  "case_law_corpus_upload_intents.pack_key": CORPUS_KEY,
  "case_law_corpus_pack_refs.pack_key": CORPUS_KEY,
  "case_law_corpus_pack_refs.location": CORPUS_KEY,
  "case_law_corpus_tombstones.location": CORPUS_KEY,
  "case_law_corpus_tombstones.pack_key": CORPUS_KEY,
  "case_law_reread_items.prior_text_s3_key": CORPUS_KEY,
  "case_law_reread_items.prior_normalized_s3_key": CORPUS_KEY,
  "case_law_reread_items.prior_ast_s3_key": CORPUS_KEY,
  "case_law_judges.portrait_s3_key": exempt("Addresses a portrait."),
  "case_law_bulk_load_shards.finalization": exempt(
    "Addresses a shard of the bulk load's own output.",
  ),

  "case_law_reconciliation_walk_pages.payload": LISTING_JSON,
  "case_law_reconciliation_items.payload": LISTING_JSON,
  "case_law_removal_reconciliation_items.payload": LISTING_JSON,

  "case_law_analysis_failures.provider_diagnostic": DERIVED_JSON,
  "case_law_citations.polarity_evidence_windows": DERIVED_JSON,
  "case_law_coverage_summaries.answer": DERIVED_JSON,
  "case_law_decision_massime.payload": DERIVED_JSON,
  "case_law_decision_reviews.opening_evidence": DERIVED_JSON,
  "case_law_decision_supplements.document_ast": DERIVED_JSON,
  "case_law_decision_supplements.metadata": DERIVED_JSON,
  "case_law_decisions.analysis": DERIVED_JSON,
  "case_law_decisions.document_ast": DERIVED_JSON,
  "case_law_decisions.extraction_warnings": DERIVED_JSON,
  "case_law_decisions.metadata": DERIVED_JSON,
  "case_law_decisions.sections": DERIVED_JSON,
  "case_law_decisions.shared_text_rule_evidence": DERIVED_JSON,
  "case_law_decisions.shared_text_rule_versions": DERIVED_JSON,
  "case_law_decisions.source_raw_part_presence": DERIVED_JSON,
  "case_law_held_decision_attachments.declared_identifiers": DERIVED_JSON,
  "case_law_held_decision_attachments.document_part": DERIVED_JSON,
  "case_law_held_decision_attachments.match_evidence": DERIVED_JSON,
  "case_law_held_decision_attachments.metadata": DERIVED_JSON,
  "case_law_judges.external_refs": DERIVED_JSON,
  "case_law_polarity_rules.surface_forms": DERIVED_JSON,
  "case_law_population_projections.buckets": DERIVED_JSON,
  "case_law_provision_extractions.unresolved_counts": DERIVED_JSON,
  "case_law_replay_audit_events.details": DERIVED_JSON,
  "case_law_replay_batches.gate_verdict": DERIVED_JSON,
  "case_law_research_answers.answer": DERIVED_JSON,
  "case_law_research_answers.run": DERIVED_JSON,
  "case_law_research_columns.content": DERIVED_JSON,
  "case_law_research_columns.tool": DERIVED_JSON,
  "case_law_sitemap_shard_counts.months": DERIVED_JSON,
  "case_law_sources.config": DERIVED_JSON,
  "case_law_sources.descriptor": DERIVED_JSON,
  "case_law_sources.reconciliation_attempts": DERIVED_JSON,
  "case_law_sources.removal_checkpoint": DERIVED_JSON,
  "eu_completion_approvals.reviewed_counts": DERIVED_JSON,
  "eu_completion_controls.batch": DERIVED_JSON,
  "eu_completion_receipts.provenance": DERIVED_JSON,

  "case_law_citation_arrivals.match_key": DOMAIN_KEY,
  "case_law_citation_doctrine_reviews.citation_key": DOMAIN_KEY,
  "case_law_citation_key_reopens.match_key": DOMAIN_KEY,
  "case_law_citation_resolution_census_runs.cursor_key": DOMAIN_KEY,
  "case_law_citation_reviews.citation_key": DOMAIN_KEY,
  "case_law_citations.citation_key": DOMAIN_KEY,
  "case_law_citations.identifier_match_key": DOMAIN_KEY,
  "case_law_coverage_summaries.key": DOMAIN_KEY,
  "case_law_decision_fallback_identities.identity_key": DOMAIN_KEY,
  "case_law_decision_judges.name_key": DOMAIN_KEY,
  "case_law_decision_reviews.reviewed_citation_key": DOMAIN_KEY,
  "case_law_decision_reviews.reviewed_docket_family_key": DOMAIN_KEY,
  "case_law_decisions.citation_key": DOMAIN_KEY,
  "case_law_decisions.docket_family_key": DOMAIN_KEY,
  "case_law_decisions.fallback_cohort_key": DOMAIN_KEY,
  "case_law_decisions.fallback_identity_key": DOMAIN_KEY,
  "case_law_decisions.language_group_key": DOMAIN_KEY,
  "case_law_failure_evidence_retry_records.record_key": DOMAIN_KEY,
  "case_law_judges.name_key": DOMAIN_KEY,
  "case_law_provision_admission.key": DOMAIN_KEY,
  "case_law_reconciliation_items.identity_key": DOMAIN_KEY,
  "case_law_sources.adapter_key": DOMAIN_KEY,
  "case_law_statute_citation_count_state.key": DOMAIN_KEY,
  "eu_completion_controls.key": DOMAIN_KEY,
} as const satisfies Record<string, RawKeyColumn>;

/** A column the sweep asks; a test plants a row in each. */
export type AskedRawKeyColumn = {
  [
    Column in keyof typeof CASE_LAW_RAW_KEY_COLUMNS
  ]: (typeof CASE_LAW_RAW_KEY_COLUMNS)[Column] extends {
    type: "asked";
  }
    ? Column
    : never;
}[keyof typeof CASE_LAW_RAW_KEY_COLUMNS];
