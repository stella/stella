// Bun follows type imports when emitting declarations. Import codes from
// their definitions so unrelated feature schemas stay out of every response.
import type { ChatTransportErrorCode } from "@stll/anonymize-chat";

import type { ActionAdmissionCode } from "./action-admission";
import type {
  SKILL_DRAFT_CONFLICT_CODE,
  SKILL_EXPORT_TOO_LARGE_CODE,
  SKILL_FROM_CHAT_REFUSAL_CODE,
  SKILL_NAME_TAKEN_CODE,
  SKILL_NOT_PUBLISHED_CODE,
  SKILL_NOTHING_TO_PUBLISH_CODE,
  SKILL_PACKAGE_REFUSAL_CODE,
  SKILL_PACKAGE_SKILL_NOT_FOUND_CODE,
  SKILL_PROPOSAL_NOT_FOUND_CODE,
  SKILL_PROPOSAL_SELF_REVIEW_CODE,
  SKILL_PROPOSAL_TAKE_OVER_REFUSAL_CODE,
  SKILL_RESOURCE_REFUSAL_CODE,
  SKILL_SOURCE_UNREACHABLE_CODE,
  SkillProposalReviewRefusal,
} from "./agent-skills";
import type {
  AI_CLIENT_ACCESS_NOT_ALLOWED_CODE,
  AiClientSettingsRefusalCode,
} from "./ai-client-access-codes";
import type { AIFailureCode } from "./ai-errors";
import type { AutoConnectSettingsRefusalCode } from "./auto-connect-codes";
import type { InvoicedWorkCode, InvoiceIssueBlockerCode } from "./billing";
import type { MEMBER_BILLING_ACCESS_REFUSAL_CODE } from "./billing-money-codes";
import type { BrowserControlErrorCode } from "./browser-control-codes";
import type { BROWSER_DOWNLOAD_REFUSAL_CODE } from "./browser-downloads-codes";
import type { BrowserSiteNoteRefusalCode } from "./browser-site-notes-codes";
import type { CAPABILITY_REQUEST_ERROR_CODE } from "./capability-request";
import type {
  CaseLawAnalysisFailureCode,
  CaseLawAnalysisUnavailableCode,
} from "./case-law-analysis-codes";
import type { CHAT_COMMAND_ERROR_CODE } from "./chat-command-codes";
import type { CONNECT_CONNECTOR_NOT_CONNECTED_CODE } from "./chat-connector-codes";
import type { ChatLocalFilesUndoRefusal } from "./chat-local-files-undo-codes";
import type {
  CHAT_LOCAL_RUN_STEP_CONTENT_CONFLICT_CODE,
  CHAT_LOCAL_RUN_STEP_CONTENT_INVALID_CODE,
  ChatLocalRunAwaitedStepRefusal,
} from "./chat-local-run-step-content-codes";
import type {
  CHAT_QUEUE_SEND_REFUSAL,
  ChatQueueErrorCode,
  ChatSendQueuesInsteadCode,
} from "./chat-queue";
import type {
  CHAT_LOCAL_RUN_ANONYMIZED_REFUSAL_CODE,
  ChatLocalRunSteerRefusal,
} from "./chat-run-target-codes";
import type { CHAT_THREAD_SCOPE_MISMATCH_CODE } from "./chat-thread-scope";
import type { ChatThreadShareRefusalCode } from "./chat-thread-shares";
import type { ChatTurnFailureCode } from "./chat-turn-errors";
import type { CITATION_CHECK_CHAT_ANONYMIZED_CODE } from "./citation-check-codes";
import type { CONFLICT_CHECK_REFUSAL_CODE } from "./conflict-checks-codes";
import type { CORRESPONDENCE_SOURCE_CHANGED_CODE } from "./correspondence-codes";
import type { ORGANIZATION_DATA_BOX_REFUSAL_CODE } from "./data-box-codes";
import type { DESKTOP_BILLING_DRAFT_REFUSAL_CODE } from "./desktop-billing-drafts-codes";
import type { DesktopRunnerFolderRestoreRefusal } from "./desktop-runner-stored";
import type { DESKTOP_DAY_ENTRIES_TOO_MANY_CODE } from "./desktop-time-entries-codes";
import type { MATTER_REFERENCE_RETIRED_CODE } from "./document-reference";
import type { DocumentTranslationRunErrorCode } from "./document-translation";
import type {
  API_FILE_SECURITY_REJECTED_ERROR_CODE,
  API_VALIDATION_ERROR_CODE,
  API_VERSION_CONFLICT_ERROR_CODE,
  CATEGORY_LIMIT_REACHED_CODE,
  CATEGORY_NOT_FOUND_ERROR_CODE,
  CHAT_CONTINUATION_REJECTED_ERROR_CODE,
  CHAT_HISTORY_CHANGED_ERROR_CODE,
  CHAT_MESSAGE_EMPTY_ERROR_CODE,
  CHAT_THREAD_NOT_FOUND_ERROR_CODE,
  CHAT_TURN_NOT_OWNED_ERROR_CODE,
  ChatAnswerAgainErrorCode,
  ChatInputRefusalCode,
  ChatMessageEditErrorCode,
  CLAUSE_DIRECTIVES_INVALID_CODE,
  CLAUSE_LIMIT_ERROR_CODE,
  CLAUSE_VERSION_LIMIT_ERROR_CODE,
  DOCUMENT_PROCESSING_LIMIT_EXCEEDED_CODE,
  DOCUMENT_TOO_LARGE_ERROR_CODE,
  DOCX_SUGGESTIONS_PENDING_LIMIT_ERROR_CODE,
  ENCRYPTED_CONTENT_ERROR_CODE,
  IDEMPOTENCY_IN_PROGRESS_CODE,
  IDEMPOTENCY_KEY_REUSED_CODE,
  MATTER_DELETION_BUSY_CODE,
  MEMBER_REMOVAL_BUSY_CODE,
  OrganizationLeaveRefusalCode,
  PREVIEW_UNAVAILABLE_ERROR_CODE,
  SAVED_SEARCH_NOT_FOUND_ERROR_CODE,
  SERVICE_BUSY_CODE,
  VERSION_CHANGE_SECTION_NOT_FOUND_ERROR_CODE,
  VERSION_FILE_REQUIRED_ERROR_CODE,
  VERSION_NOTES_UNREAD_ERROR_CODE,
  VERSION_PREDECESSOR_CHANGED_ERROR_CODE,
  VERSION_PREDECESSOR_NOT_DOCX_ERROR_CODE,
} from "./error";
import type { FEATURE_ENROLMENT_REFUSAL_CODE } from "./feature-enrolments";
import type {
  FOLIO_COLLAB_RECORD_REFUSAL,
  FOLIO_COLLAB_SEED_PREPARING_CODE,
} from "./folio-collab-codes";
import type { HOSTED_CHECKOUT_REFUSAL_CODE } from "./hosted-checkout";
import type {
  LEGAL_HOLD_ACTIVE,
  LEGAL_HOLD_ERROR_CODE,
  LEGAL_HOLD_REASON_ISSUE_CODE,
} from "./legal-holds";
import type { MatterDocumentAnnotationRefusal } from "./legal-reader-annotations";
import type { LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT_CODE } from "./legislation-expression";
import type {
  LIBRARY_COLLECTION_CYCLE_CODE,
  LIBRARY_COLLECTION_DEPTH_EXCEEDED_CODE,
  LIBRARY_COLLECTION_LIMIT_REACHED_CODE,
  LIBRARY_COLLECTION_NOT_FOUND_CODE,
  LIBRARY_EDITION_BEING_READ_CODE,
  LIBRARY_EDITION_CHANGED_CODE,
  LIBRARY_EDITION_FILES_INCOMPLETE_CODE,
  LIBRARY_EDITION_NOT_FOUND_CODE,
  LIBRARY_EDITION_WITHOUT_TEXT_CODE,
  LIBRARY_SECTION_NOT_FOUND_CODE,
  LIBRARY_SOURCE_EMPTY_CODE,
  LIBRARY_TITLE_PAGE_UNREADABLE_CODE,
  LIBRARY_UNSUPPORTED_FORMAT_CODE,
  LIBRARY_WORK_NOT_FOUND_CODE,
} from "./library";
import type { MATTER_DEADLINE_REFUSAL_CODE } from "./matter-deadlines";
import type {
  MATTER_STEWARD_HANDOVER_REQUIRED_CODE,
  MATTER_VISIBILITY_WIDENING_UNCONFIRMED_CODE,
} from "./matter-visibility";
import type { ModelRunCapCode } from "./model-run-caps";
import type { OAuthCallbackErrorCode } from "./oauth-callback-error";
import type { ORGANIZATION_EVALUATION_LIMIT_REACHED_CODE } from "./organization-create-codes";
import type { ORGANIZATION_GROUP_ERROR } from "./organization-groups";
import type { LETTERHEAD_NOT_APPLIED_CODE } from "./organization-letterhead";
import type { OUTBOUND_ACTION_REFUSAL_CODE } from "./outbound-action-codes";
import type { EMAIL_SKILL_REFUSAL_CODE } from "./outlook-ai-codes";
import type { PAGE_MEMBER_CHANGED_CODE } from "./page-member";
import type { PROFESSIONAL_USE_REQUIRED_CODE } from "./professional-use";
import type {
  AI_MONEY_COLUMN_UNAVAILABLE_CODE,
  CELL_OVERRIDE_ABSENT_CODE,
  FILE_PROPERTY_TYPE_IMMUTABLE_CODE,
  PROPERTY_OPTION_IN_USE_CODE,
} from "./property-policy";
import type { ProviderSetupErrorCode } from "./provider-setup-codes";
import type { PUBLIC_COUNTRY_UNAVAILABLE_CODE } from "./public-country-capability-codes";
import type {
  READER_ANSWER_ANCHOR_MISMATCH_CODE,
  ReaderAnswerErrorCode,
} from "./reader-answers-codes";
import type { RecordingTranscriptionRunErrorCode } from "./recording-transcription";
import type {
  BROWSER_SITE_GRANT_REFUSAL_CODE,
  CHAT_AGENT_PERMISSION_REFUSAL_CODE,
  ChatLocalRunRefusal,
  CREDIT_NOTE_EXCEEDS_ORIGINAL_CODE,
  MEMBER_ACCESS_LOST_CODE,
  MEMBER_AI_REFUSAL_CODE,
  REQUEST_OUT_OF_TIME_CODE,
  TIME_ENTRY_RATE_ADMIN_REQUIRED_CODE,
  TIME_ENTRY_RATE_REQUIRED_CODE,
} from "./refusal-constants";
import type { SellerLogoRefusalCode } from "./seller-logo";
import type { SharepointRefusalCode } from "./sharepoint";
import type { SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE } from "./sharepoint-access";
import type {
  BILLING_GUIDELINE_RESTRICTED_SKILL_CODE,
  SKILL_ACCESS_ERROR,
} from "./skill-access";
import type {
  ORGANIZATION_SIGN_IN_REQUIRED_CODE,
  SSO_SIGN_IN_REQUIRED_CODE,
  SsoCallbackErrorCode,
} from "./sso-entry";
import type { STATUTE_LIST_SORT_NEEDS_YEAR_CODE } from "./statute-list-sort";
import type {
  TimeApprovalRefusal,
  TimeReturnRefusal,
  TimeSubmitRefusal,
} from "./time-entries-codes";
import type { TIME_ENTRY_REPORT_TOO_LARGE_CODE } from "./time-entry-report-codes";
import type {
  TWO_FACTOR_SETUP_REQUIRED_CODE,
  TwoFactorSettingsRefusalCode,
} from "./two-factor-policy-codes";
import type { VerificationScopeRefusal } from "./verification-scope";
import type { MATTER_CONTACT_CAPACITY_CODE } from "./workspace-contacts";

type ValueOf<T extends Record<string, string>> = T[keyof T];
type AssertStringUnion<T extends string> = T;

/**
 * Domain refusal and error codes already defined in `@stll/api-contract`
 * submodules and `@stll/anonymize-chat`.
 */
export type DomainApiRefusalCode =
  | ActionAdmissionCode
  | AiClientSettingsRefusalCode
  | ValueOf<typeof FOLIO_COLLAB_RECORD_REFUSAL>
  | AIFailureCode
  | BrowserControlErrorCode
  | BrowserSiteNoteRefusalCode
  | CaseLawAnalysisFailureCode
  | CaseLawAnalysisUnavailableCode
  | ChatInputRefusalCode
  | ChatLocalFilesUndoRefusal
  | ChatLocalRunAwaitedStepRefusal
  | ChatLocalRunRefusal
  | ChatLocalRunSteerRefusal
  | ChatAnswerAgainErrorCode
  | ChatMessageEditErrorCode
  | ChatQueueErrorCode
  | ChatSendQueuesInsteadCode
  | ChatThreadShareRefusalCode
  | ChatTransportErrorCode
  | ChatTurnFailureCode
  | DesktopRunnerFolderRestoreRefusal
  | DocumentTranslationRunErrorCode
  | InvoiceIssueBlockerCode
  | InvoicedWorkCode
  | MatterDocumentAnnotationRefusal
  | ModelRunCapCode
  | OAuthCallbackErrorCode
  | ProviderSetupErrorCode
  | ReaderAnswerErrorCode
  | RecordingTranscriptionRunErrorCode
  | SellerLogoRefusalCode
  | SharepointRefusalCode
  | SsoCallbackErrorCode
  | TimeApprovalRefusal
  | TimeReturnRefusal
  | TimeSubmitRefusal
  | TwoFactorSettingsRefusalCode
  | AutoConnectSettingsRefusalCode
  | VerificationScopeRefusal
  | ValueOf<typeof BROWSER_DOWNLOAD_REFUSAL_CODE>
  | ValueOf<typeof BROWSER_SITE_GRANT_REFUSAL_CODE>
  | ValueOf<typeof CHAT_AGENT_PERMISSION_REFUSAL_CODE>
  | ValueOf<typeof CHAT_COMMAND_ERROR_CODE>
  | ValueOf<typeof CHAT_QUEUE_SEND_REFUSAL>
  | ValueOf<typeof CONFLICT_CHECK_REFUSAL_CODE>
  | ValueOf<typeof DESKTOP_BILLING_DRAFT_REFUSAL_CODE>
  | ValueOf<typeof EMAIL_SKILL_REFUSAL_CODE>
  | ValueOf<typeof FEATURE_ENROLMENT_REFUSAL_CODE>
  | ValueOf<typeof HOSTED_CHECKOUT_REFUSAL_CODE>
  | ValueOf<typeof LEGAL_HOLD_ERROR_CODE>
  | ValueOf<typeof MATTER_CONTACT_CAPACITY_CODE>
  | ValueOf<typeof MEMBER_ACCESS_LOST_CODE>
  | typeof REQUEST_OUT_OF_TIME_CODE
  | ValueOf<typeof MEMBER_AI_REFUSAL_CODE>
  | ValueOf<typeof MEMBER_BILLING_ACCESS_REFUSAL_CODE>
  | ValueOf<typeof ORGANIZATION_GROUP_ERROR>
  | ValueOf<typeof SKILL_ACCESS_ERROR>
  | typeof BILLING_GUIDELINE_RESTRICTED_SKILL_CODE
  | ValueOf<typeof ORGANIZATION_DATA_BOX_REFUSAL_CODE>
  | ValueOf<typeof MATTER_DEADLINE_REFUSAL_CODE>
  | ValueOf<typeof OUTBOUND_ACTION_REFUSAL_CODE>
  | ValueOf<typeof SKILL_FROM_CHAT_REFUSAL_CODE>
  | ValueOf<typeof SKILL_PACKAGE_REFUSAL_CODE>
  | SkillProposalReviewRefusal
  | ValueOf<typeof SKILL_PROPOSAL_TAKE_OVER_REFUSAL_CODE>
  | ValueOf<typeof SKILL_RESOURCE_REFUSAL_CODE>
  | typeof AI_CLIENT_ACCESS_NOT_ALLOWED_CODE
  | typeof AI_MONEY_COLUMN_UNAVAILABLE_CODE
  | typeof API_FILE_SECURITY_REJECTED_ERROR_CODE
  | typeof DOCUMENT_PROCESSING_LIMIT_EXCEEDED_CODE
  | typeof SERVICE_BUSY_CODE
  | typeof API_VALIDATION_ERROR_CODE
  | typeof API_VERSION_CONFLICT_ERROR_CODE
  | typeof CAPABILITY_REQUEST_ERROR_CODE
  | typeof CELL_OVERRIDE_ABSENT_CODE
  | typeof CHAT_CONTINUATION_REJECTED_ERROR_CODE
  | typeof CHAT_HISTORY_CHANGED_ERROR_CODE
  | typeof CHAT_LOCAL_RUN_ANONYMIZED_REFUSAL_CODE
  | typeof CHAT_LOCAL_RUN_STEP_CONTENT_CONFLICT_CODE
  | typeof CHAT_LOCAL_RUN_STEP_CONTENT_INVALID_CODE
  | typeof CHAT_MESSAGE_EMPTY_ERROR_CODE
  | typeof CHAT_THREAD_NOT_FOUND_ERROR_CODE
  | typeof CITATION_CHECK_CHAT_ANONYMIZED_CODE
  | typeof CHAT_THREAD_SCOPE_MISMATCH_CODE
  | typeof CHAT_TURN_NOT_OWNED_ERROR_CODE
  | typeof CLAUSE_LIMIT_ERROR_CODE
  | typeof CATEGORY_LIMIT_REACHED_CODE
  | typeof CATEGORY_NOT_FOUND_ERROR_CODE
  | typeof CLAUSE_DIRECTIVES_INVALID_CODE
  | typeof CLAUSE_VERSION_LIMIT_ERROR_CODE
  | typeof CONNECT_CONNECTOR_NOT_CONNECTED_CODE
  | typeof CORRESPONDENCE_SOURCE_CHANGED_CODE
  | typeof DESKTOP_DAY_ENTRIES_TOO_MANY_CODE
  | typeof DOCUMENT_TOO_LARGE_ERROR_CODE
  | typeof DOCX_SUGGESTIONS_PENDING_LIMIT_ERROR_CODE
  | typeof ENCRYPTED_CONTENT_ERROR_CODE
  | typeof FILE_PROPERTY_TYPE_IMMUTABLE_CODE
  | typeof FOLIO_COLLAB_SEED_PREPARING_CODE
  | typeof IDEMPOTENCY_IN_PROGRESS_CODE
  | typeof IDEMPOTENCY_KEY_REUSED_CODE
  | typeof LEGAL_HOLD_ACTIVE
  | typeof LIBRARY_COLLECTION_CYCLE_CODE
  | typeof LIBRARY_COLLECTION_DEPTH_EXCEEDED_CODE
  | typeof LIBRARY_COLLECTION_LIMIT_REACHED_CODE
  | typeof LIBRARY_COLLECTION_NOT_FOUND_CODE
  | typeof LIBRARY_EDITION_BEING_READ_CODE
  | typeof LIBRARY_EDITION_CHANGED_CODE
  | typeof LIBRARY_EDITION_FILES_INCOMPLETE_CODE
  | typeof LIBRARY_EDITION_NOT_FOUND_CODE
  | typeof LIBRARY_EDITION_WITHOUT_TEXT_CODE
  | typeof LIBRARY_SECTION_NOT_FOUND_CODE
  | typeof LIBRARY_SOURCE_EMPTY_CODE
  | typeof LIBRARY_TITLE_PAGE_UNREADABLE_CODE
  | typeof LIBRARY_UNSUPPORTED_FORMAT_CODE
  | typeof LIBRARY_WORK_NOT_FOUND_CODE
  | typeof LEGAL_HOLD_REASON_ISSUE_CODE
  | typeof LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT_CODE
  | typeof LETTERHEAD_NOT_APPLIED_CODE
  | typeof MATTER_REFERENCE_RETIRED_CODE
  | typeof MATTER_STEWARD_HANDOVER_REQUIRED_CODE
  | typeof MATTER_VISIBILITY_WIDENING_UNCONFIRMED_CODE
  | typeof MATTER_DELETION_BUSY_CODE
  | typeof MEMBER_REMOVAL_BUSY_CODE
  | OrganizationLeaveRefusalCode
  | typeof ORGANIZATION_EVALUATION_LIMIT_REACHED_CODE
  | typeof PREVIEW_UNAVAILABLE_ERROR_CODE
  | typeof PAGE_MEMBER_CHANGED_CODE
  | typeof PROFESSIONAL_USE_REQUIRED_CODE
  | typeof PROPERTY_OPTION_IN_USE_CODE
  | typeof PUBLIC_COUNTRY_UNAVAILABLE_CODE
  | typeof READER_ANSWER_ANCHOR_MISMATCH_CODE
  | typeof SAVED_SEARCH_NOT_FOUND_ERROR_CODE
  | typeof VERSION_CHANGE_SECTION_NOT_FOUND_ERROR_CODE
  | typeof VERSION_FILE_REQUIRED_ERROR_CODE
  | typeof VERSION_NOTES_UNREAD_ERROR_CODE
  | typeof VERSION_PREDECESSOR_CHANGED_ERROR_CODE
  | typeof VERSION_PREDECESSOR_NOT_DOCX_ERROR_CODE
  | typeof SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE
  | typeof SKILL_DRAFT_CONFLICT_CODE
  | typeof SKILL_EXPORT_TOO_LARGE_CODE
  | typeof SKILL_NAME_TAKEN_CODE
  | typeof SKILL_NOT_PUBLISHED_CODE
  | typeof SKILL_NOTHING_TO_PUBLISH_CODE
  | typeof SKILL_PACKAGE_SKILL_NOT_FOUND_CODE
  | typeof SKILL_PROPOSAL_NOT_FOUND_CODE
  | typeof SKILL_PROPOSAL_SELF_REVIEW_CODE
  | typeof SKILL_SOURCE_UNREACHABLE_CODE
  | typeof ORGANIZATION_SIGN_IN_REQUIRED_CODE
  | typeof SSO_SIGN_IN_REQUIRED_CODE
  | typeof STATUTE_LIST_SORT_NEEDS_YEAR_CODE
  | typeof TIME_ENTRY_RATE_ADMIN_REQUIRED_CODE
  | typeof TIME_ENTRY_RATE_REQUIRED_CODE
  | typeof TIME_ENTRY_REPORT_TOO_LARGE_CODE
  | typeof TWO_FACTOR_SETUP_REQUIRED_CODE;

/**
 * Shared structural and handler refusal codes emitted by API handlers that do
 * not yet live in a dedicated `@stll/api-contract` submodule.
 */
export type StructuralApiRefusalCode =
  | "CHAT_PRIVATE_INPUT_ALREADY_SUBMITTED"
  | "CHAT_PRIVATE_INPUT_TARGET_CHANGED"
  | "CHAT_SAVED_CONNECTION_EXISTS"
  | "CHAT_SECRET_UNAVAILABLE"
  | "CHAT_SECRET_UNKNOWN"
  | "FILE_USAGE_CAPACITY_EXCEEDED"
  | "FILE_USAGE_DESTINATION_UNAVAILABLE"
  | "FILE_USAGE_KEY_CONFLICT"
  | "FILE_USAGE_RESERVATION_BUSY"
  | "FILE_USAGE_STORAGE_UNAVAILABLE"
  | "MATTER_REFERENCE_ALLOCATION_EXHAUSTED"
  | "QUOTE_DECISION_UNREADABLE"
  | "access_denied"
  | "access_unavailable"
  | "account_access_unavailable"
  | "account_deletion_otp_expired"
  | "account_deletion_otp_invalid"
  | "account_deletion_sole_owner"
  | "account_deletion_task_reassignment_invalid"
  | "account_deletion_task_reassignment_limit_exceeded"
  | "account_export_account_missing"
  | "account_export_download_unavailable"
  | "account_export_request_limited"
  | "advance_deducted"
  | "advance_deduction_refused"
  | "agent_run_refused"
  | "ai-column-input-required"
  | "ai_config_decision_invalid"
  | "ai_config_decision_validation_failed"
  | "ai_config_model_invalid"
  | "ai_config_provider_invalid"
  | "ai_config_provider_unavailable"
  | "ai_config_provider_validation_failed"
  | "already_reviewed"
  | "annotation_request_id_used"
  | "anonymization_term_conflict"
  | "anonymization_term_limit_reached"
  | "attachment_required"
  | "audio_too_large"
  | "audio_too_long"
  | "audio_unreadable"
  | "author_required"
  | "billing_arrangement_stale"
  | "billing_cap_below_reserved"
  | "billing_cap_exceeded"
  | "billing_code_exists"
  | "billing_code_limit_reached"
  | "billing_code_not_found"
  | "billing_code_referenced"
  | "billing_currency_mismatch"
  | "chat_limit_reminder_unavailable"
  | "chat_prompt_required"
  | "chronology_too_large"
  | "claim_changed_during_recheck"
  | "claim_not_found"
  | "clause_not_found"
  | "clause_variant_not_found"
  | "client_not_found"
  | "chat_comment_mention_not_reader"
  | "chat_message_not_found"
  | "claim_review_actions_exhausted"
  | "claim_set_aside"
  | "comment_mention_document_closed"
  | "comment_mention_invalid"
  | "comment_mention_no_access"
  | "comment_not_found"
  | "company_not_found"
  | "contact_export_too_large"
  | "conflict"
  | "consult_local_target_conflict"
  | "copy_target_id_in_use"
  | "copy_target_id_unsupported"
  | "corpus_maintenance"
  | "correction_credit_note_first"
  | typeof CREDIT_NOTE_EXCEEDS_ORIGINAL_CODE
  | "credit_note_lines_mixed"
  | "credit_note_released_work"
  | "credit_note_replacement_issued"
  | "credit_note_replacement_reopened"
  | "credit_note_seller_differs"
  | "credited_line_amount_fixed"
  | "current_version_changed"
  | "current_version_not_found"
  | "daily_target_admin_required"
  | "daily_target_member_not_found"
  | "data_export_already_active"
  | "data_export_just_finished"
  | "data_export_not_found"
  | "data_export_part_not_found"
  | "data_export_unavailable"
  | "deepl_key_rejected"
  | "deepl_quota_exceeded"
  | "desktop_account_mismatch"
  | "desktop_account_required"
  | "desktop_device_mismatch"
  | "desktop_proof_expired"
  | "desktop_proof_invalid"
  | "desktop_proof_replayed"
  | "desktop_update_required"
  | "dictation_vocabulary_full"
  | "document_encrypted"
  | "document_format_unsupported"
  | "document_mask_over_limit"
  | "document_type_former_name_taken"
  | "document_type_former_names_full"
  | "document_type_name_taken"
  | "domain_already_exists"
  | "domain_not_found"
  | "domain_verified_elsewhere"
  | "duplicate_document"
  | "duplicate_target_version"
  | "e_invoice_not_buildable"
  | "edit_session_open"
  | "email_unavailable"
  | "email_unsubscribe_link_invalid"
  | "entity_check_cancelled"
  | "entity_limit_reached"
  | "entity_not_found"
  | "entity_read_only"
  | "entity_transfer_drops_task_links"
  | "entity_transfer_folder_holds_list_items"
  | "entity_transfer_list_item"
  | "entity_transfer_source_changed"
  | "entity_transfer_source_in_use"
  | "entity_transfer_source_limit"
  | "entity_transfer_source_referenced"
  | "entity_transfer_source_unsaved_copy"
  | "entity_transfer_unavailable"
  | "entity_transfer_unsaved_text"
  | "entry_adjustment_forbidden"
  | "fact_detail_required"
  | "fact_extraction_enqueue_failed"
  | "file_comparison_input_released"
  | "file_corrupted"
  | "file_empty"
  | "file_rejected"
  | "file_scan_failed"
  | "file_unreadable"
  | "filing_too_large"
  | "flat_fee_expenses"
  | "flat_fee_invoice_locked"
  | "folder_not_empty"
  | "folder_not_found"
  | "folio_collab_base_version_changed"
  | "folio_collab_checkpoint_changed"
  | "folio_collab_generation_changed"
  | "folio_collab_idempotency_key_reused"
  | "folio_collab_room_unreadable"
  | "folio_collab_seed_unavailable"
  | "folio_collab_snapshot_recovery_conflict"
  | "folio_collab_snapshot_revision_changed"
  | "forbidden"
  | "future_date_worked"
  | "hosted_usage_not_configured"
  | "inbox_day_not_ahead"
  | "inbox_item_needs_decision"
  | "inbox_item_not_found"
  | "inbox_item_not_passable"
  | "inbox_pass_on_to_self"
  | "inbox_person_cannot_finish"
  | "inbox_person_without_access"
  | "internal_error"
  | "internal_server_error"
  | "invalid_config"
  | "invalid_cursor"
  | "invalid_daily_target"
  | "invalid_date_range"
  | "invalid_date_worked"
  | "invalid_document_name_pattern"
  | "invalid_entry_adjustments"
  | "invalid_idempotency_key"
  | "invalid_internal_timer"
  | "invalid_language"
  | "invalid_recipe_definition"
  | "invalid_time_locked_month"
  | "invalid_time_minimum_unit"
  | "invalid_time_zone"
  | "invalid_vocabulary"
  | "invoice_changed"
  | "invoice_correction_required"
  | "invoice_e_invoice_unavailable"
  | "invoice_email_failed"
  | "invoice_email_limit"
  | "invoice_export_advance_deduction_unsupported"
  | "invoice_export_empty"
  | "invoice_export_home_currency_vat"
  | "invoice_export_missing_seller"
  | "invoice_export_not_issued"
  | "invoice_export_too_many"
  | "invoice_issued_identity_locked"
  | "invoice_link_limited"
  | "invoice_link_unavailable"
  | "invoice_line_not_creditable"
  | "invoice_link_withdrawn"
  | "invoice_not_renderable"
  | "invoice_not_sendable"
  | "invoice_number_in_other_series"
  | "invoice_number_taken"
  | "invoice_number_taken_in_matter"
  | "invoice_original_unavailable"
  | "invoice_payment_instruction_confirmation_required"
  | "invoice_payment_instruction_paused"
  | "invoice_payment_instruction_unavailable"
  | "invoice_participation_changed"
  | "invoice_receipt_refunded"
  | "invoice_refund_unavailable"
  | "invoice_removal_blocked"
  | "invoice_removal_changed"
  | "invoice_removal_reason_required"
  | "invoice_replacement_live"
  | "invoice_report_archive_too_large"
  | "invoice_report_import_unsupported"
  | "invoice_seller_unavailable"
  | "invoice_send_limit"
  | "invoice_send_outcome_unknown"
  | "invoice_send_state_changed"
  | "invoice_series_numbers_taken"
  | "invoice_total_changed"
  | "invoice_transition_unavailable"
  | "last_provider_while_required"
  | "legal_source_document_too_large"
  | "legal_source_entity_limit_reached"
  | "legal_source_file_property_missing"
  | "legal_source_structural_repair_required"
  | "list_column_limit_reached"
  | "list_column_overflow"
  | "list_item_date_needs_list"
  | "list_item_date_type_unsupported"
  | "list_item_two_dates"
  | "list_not_found"
  | "list_or_document_not_found"
  | "list_too_many_facts"
  | "matter_cannot_store_documents"
  | "max_tokens"
  | "mcp_authorization_approval_required"
  | "mcp_connection_not_found"
  | "mcp_oauth_binding_invalid"
  | "mcp_oauth_client_auth_unsupported"
  | "mcp_oauth_client_metadata_rejected"
  | "mcp_oauth_code_grant_unsupported"
  | "mcp_oauth_discovery_failed"
  | "mcp_oauth_discovery_timeout"
  | "mcp_oauth_invalid_grant"
  | "mcp_oauth_redirect_uri_refused"
  | "mcp_oauth_registration_refused"
  | "mcp_oauth_registration_unusable"
  | "member_limit_reached"
  | "memory_already_everywhere"
  | "memory_content_changed"
  | "memory_not_in_use"
  | "missing_file_field"
  | "missing_scope"
  | "model_output_invalid"
  | "name_search_unsupported"
  | "no_digital_copy"
  | "no_filings"
  | "not_found"
  | "notification_preferences_account_missing"
  | "number_series_next_numbers_used"
  | "organization_access_state_required"
  | "organization_audit_export_forbidden"
  | "organization_member_capacity_below_members"
  | "organization_member_capacity_reached"
  | "organization_slug_conflict"
  | "organization_slug_update_failed"
  | "outside_edit_window"
  | "pdf_signing_base_version_changed"
  | "pdf_signing_base_version_diverged"
  | "pdf_signing_certificate_conflict"
  | "pdf_signing_certificate_expired"
  | "pdf_signing_certificate_key_usage_forbids_signing"
  | "pdf_signing_certificate_malformed"
  | "pdf_signing_certificate_missing"
  | "pdf_signing_certificate_not_yet_valid"
  | "pdf_signing_certificate_rejected"
  | "pdf_signing_certificate_revoked"
  | "pdf_signing_certificate_unsupported_key_type"
  | "pdf_signing_certified_document"
  | "pdf_signing_digest_mismatch"
  | "pdf_signing_edit_session_open"
  | "pdf_signing_encrypted"
  | "pdf_signing_failed"
  | "pdf_signing_finalize_attempts_exhausted"
  | "pdf_signing_finalize_in_progress"
  | "pdf_signing_finalize_unavailable"
  | "pdf_signing_in_progress"
  | "pdf_signing_not_a_file"
  | "pdf_signing_not_a_pdf"
  | "pdf_signing_permission_revoked"
  | "pdf_signing_prepare_failed"
  | "pdf_signing_session_expired"
  | "pdf_signing_session_not_found"
  | "pdf_signing_signature_conflict"
  | "pdf_signing_signature_invalid"
  | "pdf_signing_stamp_off_page"
  | "pdf_signing_stamp_overflow"
  | "pdf_signing_stamp_page_not_found"
  | "pdf_signing_stamp_placement"
  | "pdf_signing_stamp_time_zone"
  | "pdf_signing_stamp_too_large"
  | "pdf_signing_stamp_too_small"
  | "pdf_signing_stamp_unreadable"
  | "pdf_signing_stamp_unrenderable"
  | "pdf_signing_too_large"
  | "pdf_signing_would_break_signatures"
  | "pending_not_found"
  | "permission_denied"
  | "playbook_document_type_renamed"
  | "playbook_scope_unresolved"
  | "practice_jurisdiction_limit_reached"
  | "practice_jurisdiction_unknown"
  | "previous_version_not_found"
  | "professional_use_statement_outdated"
  | "properties_limit_reached"
  | "provider_already_exists"
  | "provider_error"
  | "provider_key_rejected"
  | "provider_not_found"
  | "provider_rate_limited"
  | "rate_entry_activity_code_not_found"
  | "rate_entry_invalid_range"
  | "rate_entry_limit_reached"
  | "rate_entry_not_found"
  | "rate_entry_overlap"
  | "rate_entry_selector_conflict"
  | "rate_entry_user_not_member"
  | "rate_limited"
  | "rate_table_currency_changed"
  | "rate_table_default_in_use"
  | "rate_table_limit_reached"
  | "rate_table_default_required"
  | "rate_table_not_found"
  | "rate_table_rate_out_of_range"
  | "recording_transcription_in_progress"
  | "recording_unsupported"
  | "registry_configuration_required"
  | "registry_credentials_rejected"
  | "registry_request_failed"
  | "registry_secret_storage_unavailable"
  | "request_aborted"
  | "return_comment_required"
  | "same_version"
  | "scim_operation_failed"
  | "scim_token_limit_reached"
  | "scim_token_not_active"
  | "scim_token_not_found"
  | "search_history_country_clear_pending"
  | "search_history_country_unclassifiable"
  | "search_index_unavailable"
  | "seat_limit_reached"
  | "seller_profile_not_found"
  | "settlement_account_not_found"
  | "settlement_account_currency_mismatch"
  | "invalid_settlement_account"
  | "service_unavailable"
  | "signal_already_decided"
  | "signal_became_work"
  | "signal_deadline_date_fixed"
  | "signal_due_date_not_applicable"
  | "skill_install_failed"
  | "skill_name_conflict"
  | "skill_proposal_comments_required"
  | "skill_proposal_comments_too_many"
  | "skill_team_limit_reached"
  | "skill_user_limit_reached"
  | "source_changed"
  | "source_version_not_found"
  | "sso_domain_dns_failed"
  | "sso_domain_limit_reached"
  | "sso_members_not_signed_in"
  | "sso_oidc_fetch_failed"
  | "sso_oidc_invalid_document"
  | "sso_oidc_invalid_url"
  | "sso_oidc_issuer_mismatch"
  | "sso_oidc_unsupported_issuer"
  | "sso_provider_in_use_while_required"
  | "sso_provider_limit_reached"
  | "sso_provider_required"
  | "sso_request_provider_removed"
  | "sso_saml_metadata_fetch_failed"
  | "sso_saml_metadata_invalid_document"
  | "sso_saml_metadata_invalid_url"
  | "stream_incomplete"
  | "style_set_cleanup_pending"
  | "style_set_not_found"
  | "target_file_not_found"
  | "task_not_found"
  | "template_clause_link_not_found"
  | "template_lookup_format_not_found"
  | "template_not_found"
  | "time_entry_not_found"
  | "time_timer_not_found"
  | "time_entry_limit"
  | "time_entry_narrative_input_required"
  | "time_entry_rate_required"
  | "time_entry_selection_changed"
  | "time_entry_timekeeper_required"
  | "timer_admin_required"
  | "timer_completion_changed"
  | "timer_matter_inaccessible"
  | "timer_matter_required"
  | "timer_not_running"
  | "timer_original_entry_changed"
  | "timer_original_entry_inaccessible"
  | "timer_owner_unavailable"
  | "too_many_entries"
  | "too_many_unbilled_items"
  | "tool_requires_anonymization"
  | "transcript_document_too_large"
  | "transcript_folder_removed"
  | "transcript_folder_required"
  | "transcript_matter_entity_limit_reached"
  | "transcript_matter_file_property_missing"
  | "transcription_model_unavailable"
  | "transcription_vocabulary_unsupported"
  | "tree_parent_cycle"
  | "unsaved_copy_changed"
  | "unsaved_copy_id_in_use"
  | "unsaved_copy_invalid"
  | "unsaved_copy_limit_reached"
  | "unsaved_copy_not_found"
  | "unsaved_text_would_end"
  | "unsupported_format"
  | "upload_matter_entity_limit_reached"
  | "upload_not_found"
  | "upload_target_invalid"
  | "usage_confirmation_required"
  | "usage_limit_exceeded"
  | "validation_error"
  | "vat_payer_requires_vat_id"
  | "vat_rate_missing"
  | "verification_decision_model_unavailable"
  | "verification_not_found"
  | "workflow_already_running"
  | "workflow_service_tier_unavailable"
  | "workflow_waiting_list_full"
  | "workspace_not_active";

/**
 * Closed union of all machine-readable API refusal and error codes.
 */
export type ApiRefusalCode = AssertStringUnion<
  DomainApiRefusalCode | StructuralApiRefusalCode
>;
