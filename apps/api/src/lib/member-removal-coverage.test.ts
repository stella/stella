import { describe, expect, test } from "bun:test";
import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import type { PgColumn } from "drizzle-orm/pg-core";

import * as agentSchema from "@/api/db/agent-auth-schema";
import * as authSchema from "@/api/db/auth-schema";
import * as schema from "@/api/db/schema";
import type { OwedWorkKind } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import type { OwedWorkPayload } from "@/api/lib/idempotency/owed-work";
import { RETAINED_USER_ATTRIBUTION_COLUMNS } from "@/api/tests/helpers/user-attribution-retention";

import {
  ORGANIZATION_MEMBER_CLEANUP_COLUMNS,
  WORKSPACE_MEMBER_CLEANUP_COLUMNS,
} from "./member-assignment-offboarding";

type MemberIdField =
  `${string}${"user" | "User" | "member" | "Member"}Id${"" | "s"}`;

/** The paths of a stored document that hold a user id, by brand or by name. */
type MemberIdPath<T> = {
  [F in keyof T & string]: F extends MemberIdField
    ? F
    : NonNullable<T[F]> extends SafeId<"user"> | readonly SafeId<"user">[]
      ? F
      : NonNullable<T[F]> extends string | number | boolean
        ? never
        : NonNullable<T[F]> extends readonly (infer Item)[]
          ? Item extends string | number | boolean
            ? never
            : `${F}.${MemberIdPath<Item>}`
          : `${F}.${MemberIdPath<NonNullable<T[F]>>}`;
}[keyof T & string];

type OwedWorkMemberId = {
  [K in OwedWorkKind]: `${K}.${MemberIdPath<OwedWorkPayload<K>>}`;
}[OwedWorkKind];

/**
 * What a removal means for each member id owed work holds. Bound to the
 * payload schemas: a kind that names another member does not compile until it
 * is decided here.
 */
const OWED_WORK_MEMBER_IDS = {
  "version_diff.userId":
    "Whom a stored version's word count runs as; the count belongs to the matter and is still stored.",
  "task_comment_mention.userIds":
    "Whom a comment names; read again against the membership and the matter before anyone is told.",
  "chat_comment_mention.userIds":
    "Whom a comment in a chat names; read again against who reads the chat before anyone is told.",
  "document_comment_mention.mentions.authorId":
    "Who wrote the comment; read again against the membership and the matter before anyone is told.",
  "document_comment_mention.mentions.userId":
    "Whom a comment names; read again against the membership and the matter before anyone is told.",
  "mcp_token_revocation.userId":
    "Whose tokens a provider is asked to take back; organization removal keeps them for a day at most, and matter removal leaves the person's connections.",
  "task_assigned.actorUserId":
    "Who assigned a task; the work ends without a notification once they left the organization.",
  "draft_kept.actorUserId":
    "Who deleted a document or version somebody was editing; the work ends without a notification once they left the organization.",
} as const satisfies Record<OwedWorkMemberId, string>;

/**
 * A column names a member when it references the user or member table, when
 * its name says so, or when it is a JSON column listed as holding member ids.
 * Every such column needs a disposition on every removal path: cleared or
 * reassigned (from the path's own cleanup list) or retained with a reason.
 */
const MEMBER_REFERENCE_NAME =
  /(?:user|member|owner|assignee|inviter|author|reviewer|actor|approver|attorney)_ids?$|(?:^|_)by$/u;

/** JSON columns whose documents can hold user or member ids. */
const JSON_MEMBER_REFERENCE_COLUMNS = [
  "account_exports.attempt_object_keys",
  "agent_skills.citation_review",
  "audit_logs.metadata",
  "audit_logs.changes",
  "cell_metadata.metadata",
  "chat_messages.content",
  "request_idempotency_receipts.response_body",
  "chat_message_revisions.content",
  "chat_message_rewrites.content",
  "chat_run_log_entries.chunk",
  "chat_run_logs.reference_summary",
  "chat_subagent_runs.transcript",
  "desktop_edit_sessions.comment_mention_intents",
  "desktop_runner_app_calls.result",
  "desktop_runner_commands.payload",
  "desktop_runner_events.message",
  "entity_versions.collaboration_contributor_user_ids",
  "fields.content",
  "flow_run_steps.output",
  "flow_runs.trigger_source",
  // Sequenced batches and id leases name their actor, which carries a user id.
  "folio_collab_room_records.record",
  "folio_collab_rooms.comment_mention_intents",
  "legal_list_generation_candidates.suggested_assignee_user_ids",
  "owed_work.payload",
  "saved_searches.criteria",
  "signal_events.payload",
  "signals.evidence",
  "work_obligation_events.details",
  "usage_provider_webhook_events.payload",
  "time_entry_suggestions.evidence",
] as const;

/** JSON columns read and found to hold no user or member id. */
const JSON_COLUMNS_WITHOUT_MEMBER_REFERENCES = [
  "account_audit_logs.request_metadata",
  "account_deletion_requests.storage_cleanup",
  // Matter ids and a closed legal-basis literal; no member identifiers.
  "account_deletion_requests.erasure_report",
  // A place in a file: a paragraph id and a property id.
  "notifications.document_comment",
  "chat_message_revisions.edit",
  // A place, model and effort; whose choice it is is a column of its own.
  "chat_run_on_user_choices.last_run_on",
  // Ref bindings name contacts, documents, matters, properties and sources.
  "chat_subagent_runs.ref_bindings",
  // A queued user message and its send options: text, the member's stored
  // file references, matter, skill and model choices; no member ids.
  "chat_kept_queued_messages.request",
  "chat_queued_messages.request",
  "conflict_checks.parties",
  "conflict_checks.results",
  // Generation and index names, proof and seeding pass identities, document
  // counts; the actor is its own column.
  "corpus_index_generation_flips.evidence",
  // A route proof pass's key ranges: corpus keys, cursors and counts.
  "corpus_index_route_proofs.pass_ranges",
  // A route's winning attempt per retried batch: sequence to attempt number.
  "corpus_generation_routes.winners",
  // The skill's own columns by name: texts, invocation and metadata.
  "agent_skill_drafts.fields",
  "agent_skills.metadata",
  "anonymization_blacklist_entries.variants",
  "bilingual_translation_rows.warnings",
  "bilingual_translation_runs.glossary",
  "case_law_analysis_failures.provider_diagnostic",
  // The transform's output bucket and prefix and its verified shard manifest.
  "case_law_bulk_load_shards.finalization",
  // Citation evidence stores source-text offsets, not member identities.
  "case_law_citations.polarity_evidence_windows",
  // Global corpus coverage counts and source metadata contain no member identifiers.
  "case_law_coverage_summaries.answer",
  // Publisher headnotes contain court text, source identifiers and citation offsets.
  "case_law_decision_massime.payload",
  // Review evidence quotes public court text and its offsets; no member ids.
  "case_law_decision_reviews.opening_evidence",
  "case_law_decision_supplements.document_ast",
  "case_law_decision_supplements.metadata",
  "case_law_decisions.sections",
  "case_law_decisions.document_ast",
  "case_law_decisions.extraction_warnings",
  "case_law_decisions.analysis",
  "case_law_decisions.metadata",
  "case_law_decisions.shared_text_rule_versions",
  "case_law_decisions.shared_text_rule_evidence",
  // Source raw part presence stores only typed flags and skip reasons.
  "case_law_decisions.source_raw_part_presence",
  // A publisher's typed metadata of a public decision and the identifiers it
  // declares on it; no member ids.
  "case_law_held_decision_attachments.declared_identifiers",
  // Publisher sections and the public decision identifiers used to match them.
  "case_law_held_decision_attachments.document_part",
  "case_law_held_decision_attachments.match_evidence",
  "case_law_held_decision_attachments.metadata",
  "case_law_judges.external_refs",
  // Corpus population buckets: kind/value pairs derived from public decisions.
  "case_law_population_projections.buckets",
  "case_law_polarity_rules.surface_forms",
  "case_law_provision_extractions.unresolved_counts",
  "case_law_reconciliation_items.payload",
  // Temporary listings hold public publisher identities and page metadata.
  "case_law_reconciliation_walk_pages.payload",
  // Corpus removal evidence and retry state contain no member identifiers.
  "case_law_removal_reconciliation_items.payload",
  "case_law_replay_audit_events.details",
  "case_law_replay_batches.gate_verdict",
  // Public case-law object addresses and court metadata; no member identifiers.
  "case_law_reread_items.prior_state",
  "case_law_research_answers.answer",
  "case_law_research_answers.run",
  "case_law_research_columns.content",
  "case_law_research_columns.tool",
  "case_law_sitemap_shard_counts.months",
  "case_law_sources.config",
  "case_law_sources.descriptor",
  // Attempt times in milliseconds, keyed by kind of owed work or date slice.
  "case_law_sources.reconciliation_attempts",
  // Corpus enumeration cursor and publisher backoff contain no member identifiers.
  "case_law_sources.removal_checkpoint",
  "chat_thread_compactions.summary",
  "chat_thread_names.target",
  "chat_threads.active_skill",
  // Generator identifiers and corpus decision IDs contain no member identifiers.
  "chat_threads.generation_provenance",
  // A local run target names a harness and model, never a member.
  "chat_threads.chat_local_run_target",
  "clause_variants.body",
  "clause_versions.body",
  "clauses.body",
  "clauses.metadata",
  "contact_import_requests.result",
  "contacts.emails",
  "contacts.phones",
  "contacts.addresses",
  "contacts.metadata",
  "contacts.bank_accounts",
  "contacts.billing_address",
  "correspondence.data_box_envelope",
  // A PEC provider's certification data: addresses as stated in the file.
  "correspondence.certified_email_envelope",
  "correspondence.original_signature",
  "correspondence.sender",
  "correspondence.recipients_to",
  "correspondence.recipients_cc",
  "correspondence.references",
  "correspondence_allowed_senders.approved_by_display",
  "correspondence_filers.filed_by_display",
  "database_backfill_states.batch",
  "desktop_edit_handoffs.linked_account",
  // The matter, document and file version open beside the run's chat.
  "desktop_runner_runs.open_document",
  // Harness reports: ids, states, versions and models.
  "desktop_runners.harnesses",
  // Folders linked on the computer: link ids, folder names and states.
  "desktop_runners.linked_folders",
  // Background task counts keyed by run id.
  "desktop_runners.background_tasks",
  // When a stop of that work was asked for, keyed by run id.
  "desktop_runners.background_stops",
  "desktop_time_entry_batches.result",
  "desktop_edit_sessions.checkpoint_scan_warnings",
  "document_citations.decision_identifier",
  "document_citations.provision_reference",
  "document_review_findings.payload",
  "document_review_parties.parties",
  "document_review_runs.basis",
  "document_review_runs.skipped",
  "document_review_runs.withheld_sources",
  "document_translation_runs.warnings",
  "document_translation_units.application",
  "document_translation_units.warnings",
  // The names the organization gave the type before; who renamed it is not here.
  "document_types.former_names",
  "docx_suggestions.op_payload",
  "entities.organizer",
  "entities.attendees",
  "entities.recurrence",
  "entities.external_data",
  "entities.metadata",
  "entity_versions.email_filing_refusal",
  "entity_versions.source",
  "entity_views.layout",
  "eu_completion_approvals.reviewed_counts",
  "eu_completion_controls.batch",
  "eu_completion_receipts.provenance",
  "feedback_reports.context",
  "feedback_reports.deliveries",
  // Terminal AI outcomes contain a run id and timestamp, not a member id; the
  // refusal reason is a closed literal and cannot carry user-provided text.
  "fields.ai_settlement",
  "flow_definitions.steps",
  "flow_definitions.trigger",
  "flow_runs.definition_snapshot",
  "folio_collab_room_tokens.permissions",
  "folio_collab_rooms.docx_checkpoint_scan_warnings",
  "folio_collab_rooms.saved_snapshot_cut",
  "usage_provider_webhook_events.replay_audit",
  "justifications.content",
  "justifications.bounding_boxes",
  "legal_list_claim_review_events.payload",
  "legal_list_claims.anchor",
  "legal_list_claims.refs",
  "legal_list_claims.record_conflict",
  // A closed qualifier kind and the grader's explanation; no member id.
  "legal_list_claims.qualifiers",
  // Which model decided the verdict, a fallback reason and a confidence;
  // no member id.
  "legal_list_claims.decider",
  "legal_list_generation_candidate_sources.locator",
  "legal_list_item_sources.locator",
  "legal_list_verification_runs.evidence",
  // A paragraph range and its two edges (block id, offset); no member id.
  "legal_list_verification_runs.scope",
  // Edges of text a run could not read (block id, offset); no member id.
  "legal_list_verification_runs.unread_parts",
  "legal_lists.sample_case",
  "legal_reader_answer_messages.citations",
  "legal_reader_answer_messages.usage",
  "legal_reader_answers.continuation_spans",
  // Revision references and aggregate public-text counts contain no member identifiers.
  "legislation_correction_places.other_readings",
  "legislation_documents.applicability_dates",
  "legislation_documents.change_summary",
  "legislation_documents.sections",
  "legislation_documents.validity_end_dates",
  "legislation_documents.document_ast",
  "legislation_documents.metadata",
  "legislation_documents.wording_publication",
  "legislation_amendment_snapshots.coverage",
  // Global publisher effects, source evidence and channel clocks contain no member identifiers.
  "legislation_amendment_snapshots.channel_snapshots",
  "legislation_amendments.effect_details",
  "legislation_amendments.observations",
  "legislation_sources.config",
  "legislation_sources.descriptor",
  // The watch cursor stores only the public document id and its opening date.
  "legislation_work_changes.skill_version",
  "mcp_connector_authorization_reviews.observed_endpoint_origins",
  "mcp_connector_authorization_reviews.approved_endpoint_origins",
  "mcp_connectors.oauth_confirmed_endpoint_origins",
  "mcp_oauth_clients.registration_response",
  "mcp_oauth_state.authorization_response_binding",
  "mcp_user_connections.cached_tools",
  "notifications.metadata",
  "organization_settings.data_box_ids",
  "organization_settings.practice_jurisdictions",
  "organization_settings.native_tool_overrides",
  "organization_settings.disabled_native_tools",
  // Saved designs reference only organization styles and stationery.
  "organization_settings.saved_designs",
  "pdf_signing_sessions.signer_certificate_chain",
  "pdf_signing_sessions.stamp",
  "pending_uploads.purpose_data",
  "pending_uploads.finalized_result",
  "pending_uploads.rejection_details",
  "playbook_definition_versions.scope",
  "playbook_definition_versions.positions",
  "playbook_definitions.scope",
  "playbook_definitions.positions",
  "properties.content",
  "properties.tool",
  "property_dependencies.condition",
  "organization_data_exports.parts",
  "organization_data_exports.plan",
  "report_exports.template_ref",
  "report_exports.layout",
  "sanctions_contact_matches.match",
  "sanctions_entry_payloads.payload",
  "sanctions_screening_events.new_match",
  "sanctions_screening_events.old_match",
  "scheduler_jobs.schedule",
  "scheduler_jobs.payload",
  "skill_blind_tests.decisions",
  "skill_builds.checks",
  "skill_builds.folders",
  "skill_builds.sources",
  "signals.subject",
  "signals.suggestions",
  "signals.accepted_result",
  "soft_law_sources.descriptor",
  "soft_law_document_versions.raw_objects",
  "soft_law_document_versions.metadata",
  "soft_law_document_versions.source_dates",
  "soft_law_ingestion_attempts.entry",
  "soft_law_ingestion_attempts.raw_objects",
  "system_audit_runs.counts",
  "template_fills.structure_errors",
  "template_persistence_requests.result",
  "template_recipes.definition",
  "template_versions.manifest",
  "templates.manifest",
  "templates.origin",
  "workspace_view_templates.layout",
  "workspace_view_templates.template_properties",
  "workspace_views.layout",
  "oauth_access_token.confirmation",
  "oauth_client.metadata",
  "oauth_client_resource.metadata",
  "oauth_refresh_token.confirmation",
  "oauth_resource.custom_claims",
  "oauth_resource.metadata",
  "agent_trusted_issuer.attestation_policy",
  // Dates the deadline engine skipped and why; no member identifiers.
  "matter_deadlines.shifts",
  "library_revisions.completeness_manifest",
  "library_revisions.toc",
  "library_sections.blocks",
  "library_sections.notes",
  "library_sections.page_provenance",
  "library_source_files.derived_metadata",
  "library_works.authors",
  "library_works.contributors",
] as const;

/** Member references both removal paths keep, and why. */
const RETAINED_MEMBER_COLUMNS = {
  "owed_work.payload": Object.values(OWED_WORK_MEMBER_IDS).join(" "),
  "outbound_actions.user_id":
    "Actions that never left stella are removed; what was sent, or may have been, remains attributable, with current membership and thread access gating reads.",
  "oauth_grant_revocations.user_id":
    "A revocation only refuses tokens issued before it and is pruned after the access-token lifetime.",
  "desktop_time_entry_batches.user_id":
    "Terminal billing replay receipt; current membership gates access and the row cascades with account or organization deletion.",
  "account_audit_logs.user_id":
    "User-owned account audit history; matter and organization removal do not erase the user account or grant membership.",
  "security_email_log.user_id":
    "Account-scoped security email dispatch metadata; matter and organization removal do not erase the user account or grant membership.",
  "sso_provider.user_id":
    "Who registered the organization's SSO provider; the provider belongs to the organization, the attribution grants no membership or authority, and account deletion clears it.",
  "organization_sso_domain.created_by":
    "Who added the organization's SSO domain verification record; the domain belongs to the organization, the attribution grants no membership or authority, and account deletion clears it.",
  "organization_trusted_issuer.created_by":
    "Who added the organization's trusted Claude issuer; the issuer belongs to the organization, the attribution grants no membership or authority, and account deletion clears it.",
  "organization_sso_pending_member.user_id":
    "Pending SSO access request isolated from organization membership; holds no workspace authority and cascades on user deletion.",
  "scim_connection_binding.decommission_cursor_user_id":
    "SCIM decommission cursor managed by @better-auth/scim; grants no organization or matter membership.",
  "scim_group_member.scim_user_id":
    "SCIM directory group membership referencing scim_user; grants no direct organization or matter authority.",
  "library_works.created_by":
    "Organization-wide internal library work attribution; grants no membership or authority and survives member removal.",
  "library_works.updated_by":
    "Organization-wide internal library work attribution; grants no membership or authority and survives member removal.",
  "library_editions.created_by":
    "Organization-wide internal library edition attribution; grants no membership or authority and survives member removal.",
  "library_editions.updated_by":
    "Organization-wide internal library edition attribution; grants no membership or authority and survives member removal.",
  "library_collections.created_by":
    "Organization-wide internal library collection attribution; grants no membership or authority and survives member removal.",
  "library_collection_works.added_by":
    "Organization-wide internal library collection membership attribution; grants no membership or authority and survives member removal.",
  "library_source_files.created_by":
    "Organization-wide internal library source file attribution; grants no membership or authority and survives member removal.",
  "library_editorial_coverages.reviewed_by":
    "Organization-wide internal library editorial coverage reviewer attribution; grants no membership or authority and survives member removal.",
  "scim_managed_connection.created_by":
    "Audit attribution for who created the organization SCIM connection; grants no membership or authority.",
  "scim_managed_connection.decommission_started_by":
    "Audit attribution for who initiated SCIM connection decommission; grants no membership or authority.",
  "scim_managed_connection.decommissioned_by":
    "Audit attribution for who completed SCIM connection decommission; grants no membership or authority.",
  "scim_managed_connection_event.actor_id":
    "Audit attribution on managed SCIM connection events; grants no membership or authority.",
  "scim_managed_credential.created_by":
    "Audit attribution for who created a SCIM bearer credential; grants no membership or authority.",
  "scim_managed_credential.revoked_by":
    "Audit attribution for who revoked a SCIM bearer credential; grants no membership or authority.",
  "scim_projection_grant.scim_user_id":
    "SCIM role projection reference to scim_user; grants no direct workspace authority and cascades on user deletion.",
  "scim_identity_tombstone.user_id":
    "SCIM directory deprovisioning tombstone managed by @better-auth/scim; grants no organization membership and cascades on user deletion.",
  "scim_subject.user_id":
    "SCIM subject lifecycle pointer managed by @better-auth/scim; grants no organization membership and cascades on user deletion.",
  "scim_user.user_id":
    "SCIM directory user link managed by @better-auth/scim; membership is projected separately and rows cascade on user deletion.",
  "scim_projection_grant.user_id":
    "SCIM role projection record managed by @better-auth/scim; grants no direct workspace access and cascades on user deletion.",
  "organization_sso_pending_member.reviewed_by":
    "Who approved or rejected a pending SSO membership request; retained audit attribution granting no membership or authority.",
  "account_exports.attempt_object_keys":
    "Storage keys of the account's own archives, named by account id; reclamation and account deletion own them, not membership removal.",
  "account_exports.user_id":
    "Account-owned export ledger; matter and organization removal do not erase the user account, and each archive rechecks current membership when built.",
  "entity_versions.collaboration_contributor_user_ids":
    "Contribution history, not membership or write authority.",
  "folio_collab_room_records.record":
    "A collaboration room's edit journal; actors attribute edits and id leases as they were and grant no access, while room tokens and current matter access gate every read and write.",
  "legal_list_generation_candidates.suggested_assignee_user_ids":
    "Assignment suggestions; accepting a suggestion validates current membership.",
  "sanctions_contact_matches.reviewed_by":
    "Screening review attribution; current membership gates review actions.",
  "conflict_checks.run_by":
    "Conflict-check attribution on the firm's compliance record; current membership and permissions gate every read and decision.",
  "conflict_checks.decided_by":
    "Decision attribution on the firm's compliance record; it grants no membership or review authority.",
  "sanctions_screening_events.reviewer_id":
    "Screening decision history; attribution grants no membership or review authority.",
  "feature_enrolments.user_id":
    "The person's own feature opt-in; access also requires current membership, and the row cascades with the user and organization.",
  "audit_logs.trigger_user_id": "Audit trigger history.",
  "audit_logs.approved_by_user_id": "Audit approval history.",
  "buffer_object_cleanup_intents.writer_user_id":
    "Storage erasure receipt; retained for cleanup.",
  "invoice_sends.sent_by_user_id":
    "Invoice delivery history; links remain valid after account deletion.",
  "time_entries.approved_by_user_id": "Billing approval history.",
  "time_entries.returned_by_user_id": "Billing return history.",
  "usage_allocations.seat_scope_user_id":
    "Accounting scope; active seat assignment is membership-bound.",

  "account_deletion_remainders.user_id":
    "Work list of accounts already deleted; organization removal does not erase the user account.",
  "account_deletion_requests.user_id":
    "Account-scoped record; organization removal does not erase the user account.",
  "action_cost_records.user_id":
    "Retained accounting, telemetry or contribution history; no membership grant.",
  "organization_creation_requests.user_id":
    "Account-owned creation replay receipt; membership removal must not reopen the creation request, and account or organization deletion cascades the row. Grants no membership.",
  "organization_professional_use_acceptances.accepted_by_user_id":
    "Acceptance record of who created the organization; grants no membership.",
  "user_professional_use_acceptances.user_id":
    "Account-scoped acceptance record; organization removal does not erase the user account.",
  "agent_skill_comments.author_id":
    "Retained attribution or request history; this column grants no matter membership.",
  "agent_skill_comments.resolved_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "agent_skill_proposals.author_id":
    "Retained attribution or request history; this column grants no matter membership.",
  "agent_skill_proposals.reviewer_id":
    "Retained attribution or request history; this column grants no matter membership.",
  "agent_skill_revisions.created_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "agent_skills.user_id":
    "User-owned matter content or preferences; current organization/matter membership gates access.",
  "agent_skills.citation_review":
    "Published and pending citation checks retain reviewer attribution. The reviewer ID grants no access and the displayed name requires current organization membership.",
  "agent_skills.updated_by":
    "Retained last-editor attribution; a library list names the editor only while they are a member of the organization, and the column grants no access.",
  "ai_memories.user_id":
    "User-owned matter content or preferences; current organization/matter membership gates access.",
  "ai_memories.created_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "anonymization_allowlist_entries.created_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "anonymization_blacklist_entries.created_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "anonymization_blacklist_entries.updated_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "bilingual_translation_runs.requested_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "case_law_matter_links.linked_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "agent_skill_draft_files.updated_by":
    "Attribution of an unpublished change; this column grants no access.",
  "agent_skill_drafts.text_updated_by":
    "Attribution of an unpublished change; this column grants no access.",
  "agent_skill_grants.created_by": "Historical attribution for skill access.",
  "organization_tool_credentials.updated_by":
    "Historical attribution for a firm key change grants no access.",
  "organization_groups.created_by":
    "Historical attribution for group creation.",
  "organization_group_members.added_by":
    "Historical attribution for roster changes.",
  "dictation_vocabulary_terms.created_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "legislation_matter_links.linked_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "matter_deadlines.proposed_by_user_id":
    "Retained attribution or request history; this column grants no matter membership.",
  "matter_deadlines.decided_by_user_id":
    "Retained attribution or request history; this column grants no matter membership.",
  "case_law_research_columns.created_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "cell_metadata.created_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "cell_metadata.updated_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "chat_message_revisions.created_by":
    "Retained edit attribution; current thread ownership and matter membership gate access.",
  "chat_message_rewrites.author_user_id":
    "Retained authorship of a kept message; current thread access and matter membership gate reading it.",
  "chat_message_rewrites.editor_user_id":
    "Retained edit attribution; current thread access and matter membership gate reading it.",
  "chat_messages.user_id":
    "User-owned matter content or preferences; current organization/matter membership gates access.",
  "chat_secrets.user_id":
    "Short-lived private input receipt in the user's own thread; current organization membership gates access and the payload expires within a day.",
  "chat_subagent_runs.user_id":
    "A member's own delegated run in their thread; current organization/matter membership gates access and the run expires within thirty days.",
  "chat_threads.user_id":
    "User-owned matter content or preferences; current organization/matter membership gates access.",
  "chat_thread_shares.invited_by_user_id":
    "The owner who shared the thread; the share is read only with the owner's thread, which current organization/matter membership gates.",
  "chat_turns.user_id":
    "User-owned matter content or preferences; current organization/matter membership gates access.",
  "chat_kept_queued_messages.user_id":
    "Whose message it was, kept as it is while a legal hold retains the chat; nothing sends it, and only whoever may write in the chat finds it.",
  "chat_queued_messages.user_id":
    "User-owned matter content or preferences; current organization/matter membership gates access, and the queue's sender proves the member again before it sends one.",
  "chat_command_receipts.user_id":
    "A retry key of the person's own send or answer; it holds no content, current membership gates the send it answers, and it expires within a day.",
  "chat_queue_holds.user_id":
    "Why the person's own queue waits; it holds no content, and the queue's sender proves the member again before it sends anything.",
  "clause_versions.body_updated_by":
    "Historical attribution only. The history resolves a name through current organization membership.",
  "clauses.body_updated_by":
    "Working text attribution only. No access is granted by authorship.",
  "clauses.created_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "clauses.updated_by":
    "Retained last-editor attribution; a library list names the editor only while they are a member of the organization, and the column grants no access.",
  "contact_extraction_uploads.user_id":
    "Short-lived operation; current membership is revalidated before use.",
  "contact_import_requests.user_id":
    "User-owned matter content or preferences; current organization/matter membership gates access.",
  "correspondence_allowed_senders.owner_user_id":
    "Existing correspondence offboarding owns cleanup; attribution columns remain history.",
  "correspondence_allowed_senders.approved_by":
    "Existing correspondence offboarding owns cleanup; attribution columns remain history.",
  "correspondence_filers.filed_by_user_id":
    "Existing correspondence offboarding owns cleanup; attribution columns remain history.",
  "document_processing_runs.requested_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "document_review_finding_decisions.actor_id":
    "Retained attribution or request history; this column grants no matter membership.",
  "document_review_findings.decided_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "document_review_findings.applied_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "document_review_runs.requested_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "document_translation_runs.requested_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "docx_suggestions.resolved_by_user_id":
    "Retained attribution or request history; this column grants no matter membership.",
  "entities.created_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "entities.last_edited_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "entity_views.user_id":
    "User-owned matter content or preferences; current organization/matter membership gates access.",
  "eu_completion_approvals.approved_by":
    "Corpus-completion operator attribution as free text; no user id and no matter membership.",
  "eu_completion_approvals.supervised_by":
    "Corpus-completion operator attribution as free text; no user id and no matter membership.",
  "eu_completion_controls.changed_by":
    "Corpus-completion operator attribution as free text; no user id and no matter membership.",
  "expenses.user_id":
    "Retained billing records; current membership gates time APIs and timers are closed by offboarding.",
  "extraction_runs.requested_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "feedback_reports.user_id":
    "Retained accounting, telemetry or contribution history; no membership grant.",
  "file_chat_threads.user_id":
    "User-owned matter content or preferences; current organization/matter membership gates access.",
  "file_comparison_uploads.user_id":
    "Short-lived operation; current membership is revalidated before use.",
  "flow_definitions.created_by_user_id":
    "Retained attribution or request history; this column grants no matter membership.",
  "folio_collab_contributions.user_id":
    "Retained accounting, telemetry or contribution history; no membership grant.",
  "folio_collab_rooms.seed_claimed_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "infosoud_tracked_cases.created_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "legal_holds.placed_by":
    "Legal hold placement evidence; holds are audited records that grant no matter membership.",
  "legal_holds.released_by":
    "Legal hold release evidence; holds are audited records that grant no matter membership.",
  "legal_list_claim_review_events.actor_id":
    "Retained attribution or request history; this column grants no matter membership.",
  "legal_list_fact_details.updated_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "legal_list_generation_runs.requested_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "document_comment_mentions.user_id":
    "Retained attribution or request history; this column grants no matter membership.",
  "document_comment_mentions.author_id":
    "Retained attribution or request history; this column grants no matter membership.",
  "inbox_item_marks.user_id":
    "Whose Inbox a mark is about; the row policy also requires present access to the matter.",
  "inbox_item_marks.passed_on_to":
    "Whom an item was passed on to; reading it also requires present access to the matter.",
  "comment_mentions.user_id":
    "Retained attribution or request history; this column grants no matter membership.",
  "comments.author_id":
    "Retained attribution or request history; this column grants no matter membership.",
  "legal_list_item_comments.author_id":
    "Retained attribution or request history; this column grants no matter membership.",
  "legal_list_item_reviews.reviewer_id":
    "Retained attribution or request history; this column grants no matter membership.",
  "legal_list_item_source_decisions.actor_id":
    "Retained attribution or request history; this column grants no matter membership.",
  "legal_list_item_sources.verified_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "legal_list_item_sources.created_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "legal_list_items.added_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "legal_list_source_documents.updated_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "legal_list_verification_runs.requested_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "legal_list_verification_read_receipts.user_id":
    "Read-audit dedupe receipt; retained with the run, cascades on user deletion, and grants no membership.",
  "legal_lists.created_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "legal_reader_annotations.user_id":
    "User-owned matter content or preferences; current organization/matter membership gates access.",
  "legal_reader_answers.user_id":
    "User-owned matter content or preferences; current organization/matter membership gates access.",
  "matter_inbound_addresses.created_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "matter_inbound_addresses.revoked_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "notification_mutes.user_id":
    "User-owned matter content or preferences; current organization/matter membership gates access.",
  "notifications.user_id":
    "User-owned matter content or preferences; current organization/matter membership gates access.",
  "push_devices.user_id":
    "The person's own device registration, holding no organization content; alerts name nothing, and the row moves when the app signs in to another organization.",
  "pending_uploads.user_id":
    "Short-lived operation; current membership is revalidated before use.",
  "playbook_definition_versions.created_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "playbook_definitions.approved_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "playbook_definitions.updated_by":
    "Retained last-editor attribution; a library list names the editor only while they are a member of the organization, and the column grants no access.",
  "rate_entries.user_id":
    "Retained billing records; current membership gates time APIs and timers are closed by offboarding.",
  "organization_data_exports.requested_by":
    "Retained attribution or request history; the export worker re-checks the requester's current permission before every part.",
  "recording_transcription_runs.requested_by":
    "Retained attribution or request history; the transcription job re-checks the requester's current matter access before reading the recording.",
  "report_exports.requested_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "saved_searches.user_id":
    "User-owned matter content or preferences; current organization/matter membership gates access.",
  "saved_time_narratives.user_id":
    "User-owned matter content or preferences; current organization/matter membership gates access.",
  "skill_blind_tests.user_id":
    "User-owned matter content; the row policies and every read ask for the author's current organization and matter membership, and the test expires.",
  "skill_builds.user_id":
    "User-owned matter content or preferences; current organization/matter membership gates access.",
  "sharepoint_file_links.created_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "sharepoint_file_links.sync_user_id":
    "Names whose connection checks a synced link; each check holds that member's current organization and matter access before its Graph reads and again before each write, and records nothing once it is gone, so this column grants no matter membership.",
  "sharepoint_push_attempts.actor_user_id":
    "Retained attribution or request history; this column grants no matter membership.",
  "sharepoint_sync_conflicts.user_id":
    "Retained attribution or request history; this column grants no matter membership.",
  "sharepoint_write_runs.requested_by":
    "Names whose connection performs the write; the run holds that member's current organization and matter access before it starts, so this column grants no matter membership.",
  "signal_events.actor_user_id":
    "Retained attribution or request history; this column grants no matter membership.",
  "signals.assignee_user_id":
    "Retained workflow attribution; current membership gates access and actions.",
  "signals.created_by_user_id":
    "Retained attribution or request history; this column grants no matter membership.",
  "style_sets.created_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "style_sets.updated_by":
    "Retained last-editor attribution; a library list names the editor only while they are a member of the organization, and the column grants no access.",
  "template_chat_threads.user_id":
    "User-owned matter content or preferences; current organization/matter membership gates access.",
  "template_fills.user_id":
    "User-owned matter content or preferences; current organization/matter membership gates access.",
  "chat_run_on_user_choices.user_id":
    "The person's own preference; current organization membership gates access.",
  "citation_style_user_choices.user_id":
    "User-owned matter content or preferences; current organization/matter membership gates access.",
  "template_lookup_format_user_defaults.user_id":
    "User-owned matter content or preferences; current organization/matter membership gates access.",
  "template_persistence_requests.user_id":
    "User-owned matter content or preferences; current organization/matter membership gates access.",
  "template_recipes.created_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "template_versions.created_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "templates.created_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "templates.updated_by":
    "Retained last-editor attribution; a library list names the editor only while they are a member of the organization, and the column grants no access.",
  "time_daily_targets.organization_id":
    "Target configuration; active membership is required to use the time APIs.",
  "time_daily_targets.user_id":
    "Target configuration; active membership is required to use the time APIs.",
  "time_entries.user_id":
    "Retained billing records; current membership gates time APIs and timers are closed by offboarding.",
  "time_entry_suggestions.user_id":
    "Retained billing records; current membership gates time APIs and timers are closed by offboarding.",
  "time_entry_timer_states.user_id":
    "Retained billing records; current membership gates time APIs and timers are closed by offboarding.",
  "time_timer_confirmations.user_id":
    "Retained billing records; current membership gates time APIs and timers are closed by offboarding.",
  "time_timers.user_id":
    "Retained billing records; current membership gates time APIs and timers are closed by offboarding.",
  "library_usage_events.user_id":
    "Insert-only use history of an organization's library item, counted for the organization and never readable through the API; it grants no membership and is purged after the 90-day window, and account deletion erases it.",
  "unsaved_document_copies.created_by":
    "Losing membership closes private copies. Account deletion removes them with private drafts unless a legal hold retains them.",
  "usage_allocations.allocated_by_user_id":
    "Retained attribution or request history; this column grants no matter membership.",
  "usage_events.user_id":
    "Retained accounting, telemetry or contribution history; no membership grant.",
  "usage_lane_counters.user_id":
    "Retained accounting, telemetry or contribution history; no membership grant.",
  "usage_seat_assignments.assigned_by_user_id":
    "Retained attribution or request history; this column grants no matter membership.",
  "usage_seat_assignments.organization_id":
    "Membership composite FK cascades on exact member deletion.",
  "usage_seat_assignments.user_id":
    "Membership composite FK cascades on exact member deletion.",
  "user_files.user_id":
    "Account-scoped record; organization removal does not erase the user account.",
  "waiting_extraction_starts.requested_by":
    "Start waiting for a run; the requester's membership and permission are checked again before it starts, and a refused one is deleted.",
  "work_obligation_events.actor_user_id":
    "Retained attribution or request history; this column grants no matter membership.",
  "workspace_view_templates.user_id":
    "User-owned matter content or preferences; current organization/matter membership gates access.",
  "account.user_id":
    "Account-scoped record; organization removal does not erase the user account.",
  "oauth_client.user_id":
    "Account-scoped record; organization removal does not erase the user account.",
  "two_factor.user_id":
    "Account-scoped record; organization removal does not erase the user account.",
  "audit_logs.metadata": "Audit history.",
  "audit_logs.changes": "Audit history.",
  "cell_metadata.metadata":
    "Flag and lock attribution history; grants no matter membership.",
  "chat_message_revisions.content":
    "Retained conversation history; tool payloads name members as they were.",
  "chat_message_rewrites.content":
    "Retained conversation history a rewrite replaced; tool payloads name members as they were.",
  "chat_messages.content":
    "Conversation history; tool payloads name members as they were.",
  "chat_run_log_entries.chunk":
    "Run log history; tool payloads name members as they were.",
  "chat_run_logs.reference_summary":
    "Derived conversation context can retain member identifiers in text; it grants no membership and expires with the run log.",
  "chat_subagent_runs.transcript":
    "A delegated run's conversation; tool payloads name members as they were, it grants no membership and expires within thirty days.",
  "desktop_edit_sessions.comment_mention_intents":
    "Whom unsaved comments name, cleared when the edit ends; reach is checked again before anyone is told.",
  "folio_collab_rooms.comment_mention_intents":
    "Whom unsaved comments of a shared edit name; reach is checked again before anyone is told, and it goes with the room.",
  "desktop_runner_app_calls.result":
    "Answers the server gave the member's own runs, deleted with their runner on organization removal; tool results name people as they were.",
  "desktop_runner_commands.payload":
    "Commands of the member's own runs, deleted with their runner on organization removal; transcripts name members as they were.",
  "desktop_runner_events.message":
    "Messages of the member's own runs, deleted with their runner on organization removal; tool payloads name members as they were.",
  "fields.content":
    "A person property value; it names someone and grants nothing.",
  "flow_run_steps.output": "Review gate decision attribution history.",
  "saved_searches.criteria":
    "A filter value that names people; it grants nothing.",
  "signal_events.payload": "Signal assignment history.",
  "signals.evidence":
    "Derived from the obligation owner, which removal reassigns or clears.",
  "work_obligation_events.details": "Ownership change history.",
  "usage_provider_webhook_events.payload":
    "Provider entitlement record; active seat assignment is membership-bound.",
  "time_entry_suggestions.evidence":
    "Suggestion evidence history; names a membership row as it was.",
  "contacts.created_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "entity_versions.created_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "entity_versions.deleted_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "work_obligations.created_by_user_id":
    "Retained attribution or request history; this column grants no matter membership.",
  "scheduler_jobs.paused_by":
    "Retained attribution or request history; this column grants no matter membership.",
  "scheduler_jobs.locked_by": "A runner lease token, not a person.",
  "document_processing_runs.claimed_by": "A worker claim token, not a person.",
  "work_obligations.acknowledged_by_user_id":
    "Acknowledgement attribution; an ownership change resets it with the owner.",
} satisfies Record<string, string>;

/**
 * Member references organization removal clears and matter removal keeps:
 * the person stays a member of the organization.
 */
const MATTER_REMOVAL_RETAINED_COLUMNS = {
  "chat_thread_reader_states.user_id":
    "The person's own read marker and pin of a thread shared with them, while they stay in the organization; it is read only with the thread, whose every read re-checks access to its matters, and organization removal deletes it.",
  "chat_thread_shares.user_id":
    "A share naming the person stays while they stay in the organization; every read re-checks access to the thread's matters, so it shows nothing until they can open them again, and organization removal deletes it.",
  "timer_activity_devices.user_id":
    "The person's own phones in the organization, which stays theirs; the Lock Screen names a matter only while the person can still reach it, and organization removal deletes the rows.",
  "agent_skill_law_member_settings.organization_id":
    "The person's own answer for the organization, which outlives one matter; ending the membership deletes it.",
  "agent_skill_law_member_settings.user_id":
    "The person's own answer for the organization, which outlives one matter; ending the membership deletes it.",
  "billing_draft_user_settings.user_id":
    "Organization-wide consent and preferences remain for the person's other matters; organization removal deletes them.",
  "request_idempotency_receipts.user_id":
    "Organization-owned request coordination: retain through the bounded replay window so retries in other matters remain single-execution. Replay still passes the route's current authorization; organization removal clears the rows and account deletion cascades.",
  "request_idempotency_receipts.response_body":
    "Historical response cache, not membership or write authority. Current route authorization gates replay; organization removal erases the cache, while retention bounds matter-removal history without reopening creates in other matters.",
  "mcp_web_handoff.user_id":
    "Organization credential; opening a matter uses current matter access.",
  "desktop_presence.user_id":
    "Organization-scoped presence; the person stays an organization member.",
  "desktop_runners.user_id":
    "Organization-scoped runner; the person stays an organization member.",
  "desktop_runner_runs.user_id":
    "Runs of an organization-scoped runner; each MCP call intersects the run's matters with current matter access.",
  "desktop_runner_folder_restores.user_id":
    "Undos of an organization-scoped runner's chat folders; the undo routes read the turn through current chat and matter access.",
  "search_history_entries.user_id":
    "The person's own organization-scoped search history; they stay an organization member.",
  "search_history_country_clears.user_id":
    "Organization-scoped country clear barriers outlive a matter removal.",
  "search_history_owners.user_id":
    "Organization-scoped history ordering state outlives a matter removal.",
  "search_history_tombstones.user_id":
    "Organization-scoped deletion identities outlive a matter removal.",
  "clipboard_pin_envelopes.user_id":
    "The member’s encrypted clipboard pins belong to their organization membership and outlive removal from one matter.",
  "dictation_learned_fixes.user_id":
    "The person's own organization-scoped dictation spellings; they stay an organization member.",
  "agent_skill_grants.organization_id":
    "Team grants outlive matter removal. Binding reach still applies.",
  "agent_skill_grants.grantee_user_id":
    "Team grants outlive matter removal. Binding reach still applies.",
  "organization_group_members.organization_id":
    "Organization groups outlive matter removal.",
  "organization_group_members.user_id":
    "Organization groups outlive matter removal.",
  "member.user_id": "Organization membership outlives a matter removal.",
  "contacts.originating_attorney_id":
    "Organization-level attorney; the person stays an organization member.",
  "contacts.responsible_attorney_id":
    "Organization-level attorney; the person stays an organization member.",
  "flow_runs.trigger_source":
    "Every run step re-checks its actor's matter membership before it acts.",
  "mcp_user_connections.user_id":
    "Organization-scoped connection; the person stays an organization member.",
  "mcp_oauth_state.user_id":
    "Organization-scoped connection; the person stays an organization member.",
  "sharepoint_connections.user_id":
    "Organization-scoped connection; the person stays an organization member.",
  "sharepoint_oauth_state.user_id":
    "Organization-scoped connection; the person stays an organization member.",
  "chat_tool_grants.user_id":
    "The person's own organization-scoped tool approvals; every tool call still checks matter access.",
  "chat_agent_permissions.user_id":
    "The person's own organization-scoped settings for the agents on their computers; they hold no matter data.",
  "chat_browser_site_grants.user_id":
    "The person's own organization-scoped browser site approvals; they hold no matter data.",
  "chat_browser_site_notes.user_id":
    "The person's own organization-scoped notes about how websites work; the API refuses matter and personal data in them.",
  "chat_limit_reminders.user_id":
    "The person's own reminder for their own chat; it files a content-free notification, and opening the chat goes through current chat and matter access.",
  "invitation.inviter_id":
    "Organization invitation; the person stays an organization member.",
  "session.user_id":
    "Organization credential; the person stays an organization member.",
  "apikey.reference_id":
    "Organization credential; the person stays an organization member.",
  "oauth_access_token.user_id":
    "Organization credential; the person stays an organization member.",
  "oauth_refresh_token.user_id":
    "Organization credential; the person stays an organization member.",
  "oauth_consent.user_id":
    "Organization credential; the person stays an organization member.",
  "agent_registration.bound_user_id":
    "Organization credential; the person stays an organization member.",
  "agent_delegation.user_id":
    "Organization credential; the person stays an organization member.",
  "folio_collab_room_tokens.user_id":
    "Short-lived room token; current matter membership is revalidated before use.",
} satisfies Record<string, string>;

type CensusTable = {
  name: string;
  columns: readonly { name: string; json: boolean }[];
  memberForeignKeyColumns: readonly string[];
};

type RemovalPath = {
  name: string;
  cleanup: ReadonlySet<string>;
  retained: ReadonlyMap<string, string>;
};

const schemaTables = [
  ...new Set(Object.values({ ...schema, ...authSchema, ...agentSchema })),
].filter((value) => is(value, PgTable));

const COLUMN_KEYS = new Map<PgColumn, string>(
  schemaTables.flatMap((table) => {
    const config = getTableConfig(table);
    return config.columns.map(
      (column) => [column, `${config.name}.${column.name}`] as const,
    );
  }),
);

const columnKey = (column: PgColumn) => {
  const key = COLUMN_KEYS.get(column);
  if (key === undefined) {
    throw new Error(`${column.name} is not a column of the schema`);
  }
  return key;
};

const schemaCensus = (): CensusTable[] =>
  schemaTables.map((table) => {
    const config = getTableConfig(table);
    return {
      name: config.name,
      columns: config.columns.map((column) => ({
        name: column.name,
        json: column.getSQLType().startsWith("json"),
      })),
      memberForeignKeyColumns: config.foreignKeys.flatMap((fk) => {
        const reference = fk.reference();
        return ["user", "member"].includes(
          getTableConfig(reference.foreignTable).name,
        )
          ? reference.columns.map(({ name }) => name)
          : [];
      }),
    };
  });

/** Every gap between the schema and the removal paths' dispositions. */
const memberReferenceGaps = ({
  tables,
  paths,
  jsonWithMembers,
  jsonWithoutMembers,
}: {
  tables: readonly CensusTable[];
  paths: readonly RemovalPath[];
  jsonWithMembers: ReadonlySet<string>;
  jsonWithoutMembers: ReadonlySet<string>;
}): string[] => {
  const gaps: string[] = [];
  const references = new Set<string>();
  const jsonColumns = new Set<string>();
  for (const table of tables) {
    for (const column of table.columns) {
      const key = `${table.name}.${column.name}`;
      if (column.json) {
        jsonColumns.add(key);
        if (!jsonWithMembers.has(key) && !jsonWithoutMembers.has(key)) {
          gaps.push(`unclassified JSON column ${key}`);
        }
      }
      if (
        MEMBER_REFERENCE_NAME.test(column.name) ||
        table.memberForeignKeyColumns.includes(column.name) ||
        jsonWithMembers.has(key)
      ) {
        references.add(key);
      }
    }
  }
  for (const key of [...jsonWithMembers, ...jsonWithoutMembers]) {
    if (!jsonColumns.has(key)) {
      gaps.push(`stale JSON classification ${key}`);
    }
  }
  for (const path of paths) {
    for (const key of references) {
      const cleared = path.cleanup.has(key);
      const retained = path.retained.has(key);
      if (!cleared && !retained) {
        gaps.push(`${path.name}: no disposition for ${key}`);
      }
      if (cleared && retained) {
        gaps.push(`${path.name}: ${key} is both cleared and retained`);
      }
    }
    for (const key of [...path.cleanup, ...path.retained.keys()]) {
      if (!references.has(key)) {
        gaps.push(`${path.name}: stale disposition ${key}`);
      }
    }
  }
  return gaps.toSorted();
};

const organizationPath: RemovalPath = {
  name: "organization",
  cleanup: new Set(
    ORGANIZATION_MEMBER_CLEANUP_COLUMNS.map(([column]) => columnKey(column)),
  ),
  retained: new Map([
    ...Object.entries(RETAINED_MEMBER_COLUMNS),
    ...RETAINED_USER_ATTRIBUTION_COLUMNS.map(
      ({ column, reason }) => [columnKey(column), reason] as const,
    ),
  ]),
};
const matterPath: RemovalPath = {
  name: "matter",
  cleanup: new Set(
    WORKSPACE_MEMBER_CLEANUP_COLUMNS.map(([column]) => columnKey(column)),
  ),
  retained: new Map([
    ...Object.entries(RETAINED_MEMBER_COLUMNS),
    ...RETAINED_USER_ATTRIBUTION_COLUMNS.map(
      ({ column, reason }) => [columnKey(column), reason] as const,
    ),
    ...Object.entries(MATTER_REMOVAL_RETAINED_COLUMNS),
  ]),
};
/** The schema census with one table replaced by a deliberately wrong fixture. */
const withTable = (
  name: string,
  change: (table: CensusTable) => CensusTable,
): CensusTable[] =>
  schemaCensus().map((table) => (table.name === name ? change(table) : table));

const census = {
  paths: [organizationPath, matterPath],
  jsonWithMembers: new Set<string>(JSON_MEMBER_REFERENCE_COLUMNS),
  jsonWithoutMembers: new Set<string>(JSON_COLUMNS_WITHOUT_MEMBER_REFERENCES),
};

describe("member removal schema coverage", () => {
  test("chat repair receipts retain only organization-owned metadata on member removal", () => {
    // Repair history belongs to the organization, contains no member data,
    // and is erased by its organization FK rather than member offboarding.
    const receipt = schemaCensus().find(
      (table) => table.name === "chat_content_v3_backfill_receipts",
    );
    expect(receipt).toBeDefined();
    expect(receipt?.memberForeignKeyColumns).toEqual([]);
    expect(receipt?.columns.map((column) => column.name).toSorted()).toEqual([
      "from_version",
      "message_id",
      "organization_id",
      "outcome",
      "reason",
      "recorded_at",
      "row_id",
      "source",
    ]);
    expect(receipt?.columns.some((column) => column.json)).toBe(false);
  });

  test("every column naming a member has a disposition on both removal paths", () => {
    expect(memberReferenceGaps({ ...census, tables: schemaCensus() })).toEqual(
      [],
    );
  });

  test("a new member column on a covered table needs its own disposition", () => {
    const tables = withTable("workspaces", (table) => ({
      name: table.name,
      columns: [
        ...table.columns,
        { name: "approver_user_id", json: false },
        { name: "reviewed_by", json: false },
      ],
      memberForeignKeyColumns: table.memberForeignKeyColumns,
    }));
    expect(memberReferenceGaps({ ...census, tables })).toEqual([
      "matter: no disposition for workspaces.approver_user_id",
      "matter: no disposition for workspaces.reviewed_by",
      "organization: no disposition for workspaces.approver_user_id",
      "organization: no disposition for workspaces.reviewed_by",
    ]);
  });

  test("a member foreign key and a new JSON column are both caught", () => {
    const tables = withTable("contacts", (table) => ({
      name: table.name,
      columns: [
        ...table.columns,
        { name: "partner", json: false },
        { name: "grants", json: true },
      ],
      memberForeignKeyColumns: [...table.memberForeignKeyColumns, "partner"],
    }));
    expect(memberReferenceGaps({ ...census, tables })).toEqual([
      "matter: no disposition for contacts.partner",
      "organization: no disposition for contacts.partner",
      "unclassified JSON column contacts.grants",
    ]);
  });

  test("a column one path clears still needs a reason on the other path", () => {
    const matterOnly = new Map(
      Object.entries(MATTER_REMOVAL_RETAINED_COLUMNS).filter(
        ([key]) => key !== "contacts.originating_attorney_id",
      ),
    );
    expect(
      memberReferenceGaps({
        ...census,
        tables: schemaCensus(),
        paths: [
          {
            ...matterPath,
            retained: new Map([
              ...Object.entries(RETAINED_MEMBER_COLUMNS),
              ...RETAINED_USER_ATTRIBUTION_COLUMNS.map(
                ({ column, reason }) => [columnKey(column), reason] as const,
              ),
              ...matterOnly,
            ]),
          },
        ],
      }),
    ).toEqual(["matter: no disposition for contacts.originating_attorney_id"]);
  });
});
