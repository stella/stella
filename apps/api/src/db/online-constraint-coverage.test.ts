import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";

import { ENTITY_FEATURE_GATE_CONSTRAINT_NAMES } from "./entity-feature-gate-repair";
import { ONLINE_CONSTRAINT_VALIDATIONS } from "./online-migrations";

const DRIZZLE = new URL("../../drizzle/", import.meta.url);

/** Each constraint clause a migration runs, in order, with its table. */
const CLAUSE =
  /ALTER TABLE\s+(?:ONLY\s+)?(?:IF EXISTS\s+)?(?:"?public"?\.)?"?(?<table>\w+)"?|(?<verb>ADD|DROP|VALIDATE) CONSTRAINT\s+(?:IF EXISTS\s+)?"?(?<name>\w+)"?(?<rest>(?:(?!\b(?:ADD|DROP|VALIDATE) CONSTRAINT\b|;|--> statement-breakpoint)[\s\S])*)/giu;

type ConstraintState = { owed: boolean; migration: string };

/**
 * Which constraints the migrations leave NOT VALID, replayed in order: a NOT
 * VALID add owes a validation, and a valid add, a drop or a VALIDATE in a
 * later migration settles it.
 */
const owedValidations = () => {
  const states = new Map<string, ConstraintState>();
  const migrations = readdirSync(DRIZZLE, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map(({ name }) => name)
    .toSorted();
  for (const migration of migrations) {
    // Comments name constraints too; only statements count.
    const sql = readFileSync(
      new URL(`${migration}/migration.sql`, DRIZZLE),
      "utf-8",
    ).replaceAll(/^\s*--(?!> statement-breakpoint).*$/gmu, "");
    let table: string | undefined;
    for (const match of sql.matchAll(CLAUSE)) {
      const groups = match.groups ?? {};
      if (groups["table"] !== undefined) {
        table = groups["table"];
        continue;
      }
      const name = groups["name"];
      if (table === undefined || name === undefined) {
        continue;
      }
      const key = `${table}.${name}`;
      const owed =
        groups["verb"]?.toUpperCase() === "ADD" &&
        /\bNOT VALID\b/iu.test(groups["rest"] ?? "");
      states.set(key, { owed, migration });
    }
  }
  return new Map([...states].filter(([, { owed }]) => owed));
};

/**
 * NOT VALID constraints that migrations before this check left without an
 * online validation. Shrink-only: give one an online validation (or validate
 * it in a migration) and remove it here.
 */
const UNOWNED_BEFORE_THIS_CHECK: ReadonlySet<string> = new Set([
  "audit_logs.audit_logs_activity_category_check",
  "audit_logs.audit_logs_approval_status_check",
  "audit_logs.audit_logs_performer_type_check",
  "audit_logs.audit_logs_trigger_type_check",
  "bilingual_translation_rows.bilingual_translation_rows_table_layout_values_check",
  "case_law_citation_resolution_census.case_law_citation_resolution_census_bucket_values",
  "case_law_citations.citations_cited_court_country_values",
  "case_law_citations.citations_cited_decision_type_hint_values",
  "case_law_citations.citations_cited_sheet_number_shape",
  "case_law_citations.citations_identifier_type_values",
  "case_law_citations.citations_resolution_rule_id_values",
  "case_law_corpus_index_projections.case_law_corpus_index_projections_accounted_shape",
  "case_law_decision_identifiers.case_law_decision_identifiers_independent_claims",
  "case_law_decision_identifiers.case_law_decision_identifiers_type_values",
  "case_law_decisions.case_law_decisions_case_number_type_values",
  "case_law_decisions.case_law_decisions_corpus_mirror_status_values",
  "case_law_decisions.case_law_decisions_court_id_by_country",
  "case_law_decisions.case_law_decisions_parsed_input_state_check",
  "case_law_decisions.case_law_decisions_pending_corpus_mirror_has_no_pointers",
  "case_law_decisions.case_law_decisions_projection_epoch_nonnegative",
  "case_law_decisions.case_law_decisions_redacted_payload_erased",
  "case_law_held_decision_attachments.case_law_held_decision_attachments_basis_values",
  "case_law_held_decision_attachments.case_law_held_decision_attachments_document_shape",
  "case_law_held_decision_attachments.case_law_held_decision_attachments_review_shape",
  "case_law_index_jobs.case_law_index_jobs_operation_values",
  "case_law_index_jobs.case_law_index_jobs_succeeded_error_message",
  "case_law_ingestion_events.case_law_ingestion_events_status_valid",
  "case_law_ingestion_failure_evidence.case_law_failure_evidence_retry_values_check",
  "case_law_provision_citations.provision_citations_applied_version_shape",
  "case_law_provision_citations.provision_citations_eu_work_identity",
  "case_law_provision_citations.provision_citations_misprint_correction_shape",
  "case_law_provision_citations.provision_citations_name_segment_shape",
  "case_law_provision_citations.provision_citations_print_segment_shape",
  "case_law_provision_citations.provision_citations_selection_values",
  "case_law_provision_citations.provision_citations_span_role_values",
  "case_law_provision_citations.provision_citations_target_status_values",
  "case_law_provision_citations.provision_citations_work_number_shape",
  "case_law_sources.case_law_sources_checkpoint_observation_order_monotonic",
  "chat_local_run_step_contents.chat_local_run_step_contents_awaited_check",
  "chat_local_run_step_contents.chat_local_run_step_contents_message_fk",
  "chat_local_run_step_contents.chat_local_run_step_contents_outcome_check",
  "chat_local_run_step_contents.chat_local_run_step_contents_owner_check",
  "chat_messages.chat_messages_revision_nonnegative",
  "chat_run_log_entries.chat_run_log_entries_text_end_check",
  "chat_run_logs.chat_run_logs_reference_summary_size_check",
  "chat_thread_shares.chat_thread_shares_role_check",
  "chat_threads.chat_threads_chat_cloud_approvals_check",
  "chat_threads.chat_threads_generation_provenance_valid",
  "contacts.contacts_date_of_birth_check",
  "contacts.contacts_nationality_codes_check",
  "contacts.contacts_person_details_check",
  "desktop_runner_runs.desktop_runner_runs_harness_boundary_check",
  "desktop_runner_runs.desktop_runner_runs_harness_session_lost_check",
  "entities.entities_list_item_type_task_only",
  "extracted_content.extracted_content_ocr_payload_complete_check",
  "extracted_content.extracted_content_source_entity_version_id_entity_versions_id_f",
  "extracted_content.extracted_content_source_field_id_fields_id_fk",
  "extracted_content.extracted_content_source_sha256_hex_check",
  "flow_run_steps.flow_run_steps_review_task_entity_id_entities_id_fk",
  "folio_collab_room_tokens.folio_collab_room_tokens_source_session_id_session_id_fk",
  "hosted_checkout_claims.hosted_checkout_claims_url_has_session_check",
  "invoice_lines.invoice_lines_billing_purpose_check",
  "invoices.invoices_billing_mode_check",
  "legal_list_claim_review_events.legal_list_claim_review_events_carried_from_check",
  "legal_list_claim_review_events.legal_list_claim_review_events_kind_check",
  "legal_list_claim_review_events.legal_list_claim_review_events_reason_check",
  "legislation_amendments.legislation_amendments_effect_projection",
  "legislation_documents.legislation_documents_projection_epoch_nonnegative",
  "legislation_index_jobs.legislation_index_jobs_operation_values",
  "legislation_index_jobs.legislation_index_jobs_succeeded_error_message",
  "organization.organization_monitoring_slug_check",
  "organization_sso_policy.organization_sso_policy_provisioning_mode_check",
  "organization_sso_policy.organization_sso_policy_seat_limit_check",
  "playbook_definitions.playbook_definitions_approved_by_fk",
  "rate_entries.rate_entries_exclusive_target_check",
  "rate_entries.rate_entries_role_check",
  "report_exports.report_exports_result_field_fk",
  "scheduler_jobs.scheduler_jobs_parking_check",
  "scheduler_jobs.scheduler_jobs_pause_attribution_check",
  "scheduler_jobs.scheduler_jobs_pause_audit_unpausable_check",
  "scheduler_jobs.scheduler_jobs_pause_finite_check",
  "session.session_monitoring_principal_check",
  "sharepoint_connections.sharepoint_connections_state_fields_check",
  "signals.signals_kind_check",
  "signals.signals_kind_origin_check",
  "sso_provider.sso_provider_single_protocol_check",
  "style_sets.style_sets_scan_state_check",
  "template_versions.template_versions_scan_state_check",
  "templates.templates_scan_state_check",
  "time_entries.time_entries_activity_group_check",
  "time_entries.time_entries_approval_provenance_check",
  "time_entries.time_entries_approver_user_id_user_id_fk",
  "time_entries.time_entries_client_workspace_check",
  "time_entries.time_entries_invoice_attachment_check",
  "time_entries.time_entries_return_metadata_check",
  "usage_events.usage_events_action_identity_pair",
  "work_obligations.work_obligations_source_type_check",
]);

test("every NOT VALID constraint the migrations leave is validated by an online step", () => {
  const owned = new Set(
    ONLINE_CONSTRAINT_VALIDATIONS.map(
      ({ tableName, constraintName }) => `${tableName}.${constraintName}`,
    ),
  );
  // The entity feature gate repair validates its checks on every relation of
  // the gate graph, and reads as incomplete while one is NOT VALID.
  const gateChecks: ReadonlySet<string> = new Set(
    ENTITY_FEATURE_GATE_CONSTRAINT_NAMES,
  );
  const unowned = [...owedValidations()]
    .filter(
      ([key]) =>
        !owned.has(key) && !gateChecks.has(key.slice(key.indexOf(".") + 1)),
    )
    .map(([key]) => key)
    .toSorted();
  expect(unowned.filter((key) => !UNOWNED_BEFORE_THIS_CHECK.has(key))).toEqual(
    [],
  );
  expect(
    [...UNOWNED_BEFORE_THIS_CHECK].filter((key) => !unowned.includes(key)),
  ).toEqual([]);
});
