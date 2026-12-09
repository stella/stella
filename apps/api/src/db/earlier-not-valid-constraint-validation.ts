import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

/**
 * Constraints that earlier migrations added NOT VALID and that no online step
 * validated. Each one admits every stored row already: it reads only columns
 * its migration added NULL or with a default it accepts, widens a check that
 * was validated before, came with a new empty table, or was preceded by a
 * statement in its migration that rules a violating row out. The scheduler
 * pause check also holds because every startup since it was added bounds the
 * open-ended pauses written before it (`boundSchedulerPauses`), and the
 * review reason check because
 * 20261209114652_legal_list_claim_review_reason_cutoff exempts the events
 * recorded before reasons were required. The ingestion status and monitoring
 * session checks restrict values that only the current writers produce. So
 * there is no data work, only one scan per constraint; a stored row that
 * broke one would leave its validation blocked and change nothing.
 */
const EARLIER_NOT_VALID_CONSTRAINT_NAMES = {
  audit_logs: [
    "audit_logs_activity_category_check",
    "audit_logs_approval_status_check",
    "audit_logs_performer_type_check",
    "audit_logs_trigger_type_check",
  ],
  bilingual_translation_rows: [
    "bilingual_translation_rows_table_layout_values_check",
  ],
  case_law_citation_resolution_census: [
    "case_law_citation_resolution_census_bucket_values",
  ],
  case_law_citations: [
    "citations_cited_court_country_values",
    "citations_cited_decision_type_hint_values",
    "citations_cited_sheet_number_shape",
    "citations_identifier_type_values",
    "citations_resolution_rule_id_values",
  ],
  case_law_decision_identifiers: [
    "case_law_decision_identifiers_independent_claims",
    "case_law_decision_identifiers_type_values",
  ],
  case_law_decisions: [
    "case_law_decisions_case_number_type_values",
    "case_law_decisions_corpus_mirror_status_values",
    "case_law_decisions_court_id_by_country",
    "case_law_decisions_parsed_input_state_check",
    "case_law_decisions_pending_corpus_mirror_has_no_pointers",
    "case_law_decisions_projection_epoch_nonnegative",
  ],
  case_law_held_decision_attachments: [
    "case_law_held_decision_attachments_basis_values",
    "case_law_held_decision_attachments_document_shape",
    "case_law_held_decision_attachments_review_shape",
  ],
  case_law_index_jobs: ["case_law_index_jobs_operation_values"],
  case_law_ingestion_events: ["case_law_ingestion_events_status_valid"],
  case_law_ingestion_failure_evidence: [
    "case_law_failure_evidence_retry_values_check",
  ],
  case_law_sources: ["case_law_sources_checkpoint_observation_order_monotonic"],
  chat_local_run_step_contents: [
    "chat_local_run_step_contents_awaited_check",
    "chat_local_run_step_contents_message_fk",
    "chat_local_run_step_contents_outcome_check",
    "chat_local_run_step_contents_owner_check",
  ],
  chat_messages: ["chat_messages_revision_nonnegative"],
  chat_run_log_entries: ["chat_run_log_entries_text_end_check"],
  chat_run_logs: ["chat_run_logs_reference_summary_size_check"],
  chat_thread_shares: ["chat_thread_shares_role_check"],
  chat_threads: [
    "chat_threads_chat_cloud_approvals_check",
    "chat_threads_generation_provenance_valid",
  ],
  contacts: [
    "contacts_date_of_birth_check",
    "contacts_nationality_codes_check",
    "contacts_person_details_check",
  ],
  desktop_runner_runs: [
    "desktop_runner_runs_harness_boundary_check",
    "desktop_runner_runs_harness_session_lost_check",
  ],
  entities: ["entities_list_item_type_task_only"],
  extracted_content: [
    "extracted_content_ocr_payload_complete_check",
    "extracted_content_source_entity_version_id_entity_versions_id_f",
    "extracted_content_source_field_id_fields_id_fk",
    "extracted_content_source_sha256_hex_check",
  ],
  flow_run_steps: ["flow_run_steps_review_task_entity_id_entities_id_fk"],
  folio_collab_room_tokens: [
    "folio_collab_room_tokens_source_session_id_session_id_fk",
  ],
  hosted_checkout_claims: ["hosted_checkout_claims_url_has_session_check"],
  invoice_lines: ["invoice_lines_billing_purpose_check"],
  invoices: ["invoices_billing_mode_check"],
  legal_list_claim_review_events: [
    "legal_list_claim_review_events_carried_from_check",
    "legal_list_claim_review_events_kind_check",
    "legal_list_claim_review_events_reason_check",
  ],
  legislation_amendments: ["legislation_amendments_effect_projection"],
  legislation_documents: ["legislation_documents_projection_epoch_nonnegative"],
  legislation_index_jobs: ["legislation_index_jobs_operation_values"],
  organization: ["organization_monitoring_slug_check"],
  organization_sso_policy: [
    "organization_sso_policy_provisioning_mode_check",
    "organization_sso_policy_seat_limit_check",
  ],
  playbook_definitions: ["playbook_definitions_approved_by_fk"],
  rate_entries: [
    "rate_entries_exclusive_target_check",
    "rate_entries_role_check",
  ],
  report_exports: ["report_exports_result_field_fk"],
  scheduler_jobs: [
    "scheduler_jobs_parking_check",
    "scheduler_jobs_pause_attribution_check",
    "scheduler_jobs_pause_audit_unpausable_check",
    "scheduler_jobs_pause_finite_check",
  ],
  session: ["session_monitoring_principal_check"],
  signals: ["signals_kind_check", "signals_kind_origin_check"],
  sso_provider: ["sso_provider_single_protocol_check"],
  style_sets: ["style_sets_scan_state_check"],
  template_versions: ["template_versions_scan_state_check"],
  templates: ["templates_scan_state_check"],
  time_entries: [
    "time_entries_activity_group_check",
    "time_entries_approval_provenance_check",
    "time_entries_approver_user_id_user_id_fk",
    "time_entries_client_workspace_check",
    "time_entries_invoice_attachment_check",
    "time_entries_return_metadata_check",
  ],
  usage_events: ["usage_events_action_identity_pair"],
  work_obligations: ["work_obligations_source_type_check"],
} as const satisfies Record<string, readonly string[]>;

/** A table holding one of these constraints. */
export type EarlierNotValidConstraintTable =
  keyof typeof EARLIER_NOT_VALID_CONSTRAINT_NAMES;

const INTRODUCED_BY = "20261209114652_legal_list_claim_review_reason_cutoff";

export const EARLIER_NOT_VALID_CONSTRAINTS = Object.entries(
  EARLIER_NOT_VALID_CONSTRAINT_NAMES,
).flatMap(([tableName, constraintNames]) =>
  constraintNames.map((constraintName) => ({ tableName, constraintName })),
) satisfies readonly OnlineConstraintValidation[];

/**
 * One repair per constraint, each read back from the catalog, so an
 * interrupted drain resumes at the first constraint still NOT VALID. Each
 * runs through the table gate with the lock `validateConstraint` picks: SHARE
 * UPDATE EXCLUSIVE for a CHECK or a foreign key between tables without forced
 * row security, so readers and writers keep going while it scans, and the
 * writer-blocking hold budget for the one foreign key whose referencing table
 * forces row security (`chat_local_run_step_contents_message_fk`).
 */
export const EARLIER_NOT_VALID_CONSTRAINT_VALIDATIONS =
  EARLIER_NOT_VALID_CONSTRAINTS.map(
    (constraint) =>
      ({
        name: constraint.constraintName,
        introducedBy: INTRODUCED_BY,
        readCompletion: async (connection) =>
          await readConstraintCompletion({
            connection,
            tableName: constraint.tableName,
            constraintName: constraint.constraintName,
            repairName: constraint.constraintName,
          }),
        repair: async (connection, tables) =>
          await validateOnlineConstraints({
            connection,
            tables,
            constraints: [constraint],
          }),
      }) satisfies OnlineRepair,
  );
