// Browser wire baseline for v0.9.136. Keep independent of live feature schemas.
// Nominal identifiers and money retain the workspace brand identities.
import type { SafeId } from "@stll/api-contract/safe-id";
import type { CentsAmount } from "@stll/money";

export type ReleasedOperations<
  AdditionalCode extends string,
  OpenValue,
  AdditionalDiagnosticCode extends string,
  AdditionalRefusalFields,
> = {
  v1: {
    contacts: {
      ":contactId": {
        get: {
          body: unknown;
          params: {
            contactId: string;
          };
          query: unknown;
          headers: ReadHeaders;
          response: Refusals<
            AdditionalCode,
            AdditionalDiagnosticCode,
            AdditionalRefusalFields
          > & {
            200: {
              id: SafeId<"contact">;
              organizationId: SafeId<"organization">;
              type: ContactKind;
              prefix: NullableText;
              firstName: NullableText;
              middleName: NullableText;
              lastName: NullableText;
              suffix: NullableText;
              dateOfBirth: BirthDate;
              nationalityCodes: string[];
              organizationName: NullableText;
              sanctionsMonitoringMode: Monitoring;
              displayName: string;
              notes: NullableText;
              emails:
                | {
                    isPrimary: boolean;
                    label?: string;
                    type: EmailKind;
                    address: string;
                  }[]
                | null;
              phones:
                | {
                    isPrimary: boolean;
                    label?: string;
                    type: PhoneKind;
                    number: string;
                  }[]
                | null;
              addresses:
                | {
                    isPrimary: boolean;
                    label?: string;
                    line2?: string;
                    city?: string;
                    state?: string;
                    postalCode?: string;
                    country?: string;
                    type: AddressKind;
                    line1: string;
                  }[]
                | null;
              tags: StringList;
              metadata:
                | ({
                    dataBoxes?: {
                      isPrimary: boolean;
                      label?: string;
                      id: string;
                    }[];
                    customFields?: {
                      id: string;
                      label: string;
                      value: string;
                    }[];
                  } & {
                    version: 1;
                    custom?: JsonObject;
                  })
                | null;
              color: NullableText;
              timeBillingFormat: BillingFormat;
              registrationNumber: NullableText;
              taxId: NullableText;
              vatId: NullableText;
              vatPayer: boolean | null;
              bankAccounts:
                | {
                    iban?: string;
                    bic?: string;
                    accountNumber?: string;
                    bankName?: string;
                    currency?: string;
                  }[]
                | null;
              billingAddress: {
                line1?: string;
                line2?: string;
                city?: string;
                state?: string;
                postalCode?: string;
                country?: string;
              } | null;
              defaultHourlyRate: CentsAmount | null;
              currency: NullableText;
              paymentTermDays: number | null;
              invoiceLanguage: Language;
              originatingAttorneyId: NullableText;
              originatingAttorney: Owner;
              responsibleAttorneyId: NullableText;
              responsibleAttorney: Owner;
              externalSource: NullableText;
              externalId: NullableText;
              externalChangeKey: NullableText;
              importedAt: string | null;
              createdBy: NullableText;
              createdAt: string;
              updatedAt: string;
              clientMatterCount: number;
              clientMatters: {
                color: NullableText;
                createdAt: string;
                id: SafeId<"workspace">;
                name: string;
              }[];
              partyCount: number;
              partyMatters: {
                color: NullableText;
                createdAt: string;
                id: SafeId<"workspace">;
                name: string;
                roles: Role[];
              }[];
            };
          };
        };
      };
      export: {
        get: {
          body: unknown;
          params: unknown;
          query: {
            format?: ExportFormat;
          };
          headers: ReadHeaders;
          response: Refusals<
            AdditionalCode,
            AdditionalDiagnosticCode,
            AdditionalRefusalFields
          > & {
            200:
              | string
              | {
                  version: 1;
                  contacts: {
                    address_line_1: string;
                    address_line_2: string;
                    city: string;
                    country: string;
                    date_of_birth: string;
                    display_name: string;
                    first_name: string;
                    last_name: string;
                    middle_name: string;
                    nationality_codes: string;
                    notes: string;
                    organization_name: string;
                    postal_code: string;
                    prefix: string;
                    primary_email: string;
                    primary_phone: string;
                    registration_number: string;
                    state: string;
                    suffix: string;
                    tags: string;
                    tax_id: string;
                    type: string;
                  }[];
                };
          };
        };
      };
    };
    chat: {
      "tool-grants": {
        coverage: {
          get: {
            body: unknown;
            params: unknown;
            query: {
              threadId: string;
              toolName: string;
            };
            headers: ReadHeaders;
            response: Refusals<
              AdditionalCode,
              AdditionalDiagnosticCode,
              AdditionalRefusalFields
            > & {
              200: {
                covered: boolean;
              };
            };
          };
        };
      };
      threads: {
        ":threadId": {
          turns: {
            ":turnId": {
              join: {
                get: {
                  body: unknown;
                  params: ReplayParams;
                  query: ReplayQuery;
                  headers: ReadHeaders;
                  response: Refusals<
                    AdditionalCode,
                    AdditionalDiagnosticCode,
                    AdditionalRefusalFields
                  > & {
                    200:
                      | ReadableStream<
                          Uint8Array<ArrayBuffer | SharedArrayBuffer>
                        >
                      | Preparing
                      | Running
                      | Transcript<OpenValue>;
                  };
                };
              };
              resume: {
                get: {
                  body: unknown;
                  params: ReplayParams;
                  query: ReplayQuery;
                  headers: ReadHeaders;
                  response: Refusals<
                    AdditionalCode,
                    AdditionalDiagnosticCode,
                    AdditionalRefusalFields
                  > & {
                    200: Preparing | Running | Transcript<OpenValue>;
                  };
                };
              };
            };
          };
        };
      };
    };
  };
};
type ExportFormat = "csv" | "json" | undefined;
type ContactKind = "organization" | "person";
type ReplayQuery = {
  workspaceId?: string | undefined;
  runId?: string | undefined;
  lastEventId?: string | undefined;
};
type Owner = {
  id: string;
  image: NullableText;
  name: string;
} | null;
type Role =
  | "co_counsel"
  | "expert_witness"
  | "judge"
  | "mediator"
  | "opposing_counsel"
  | "opposing_party"
  | "other"
  | "third_party"
  | "witness";
type AddressKind =
  "billing" | "home" | "mailing" | "office" | "other" | "service";
type JsonObject = {
  [key: string]: JsonValue;
};
type EmailKind = "other" | "personal" | "work";
type BirthDate = Year | Month | Day | null;
type ReplayParams = {
  threadId: string;
  turnId: string;
};

type ReadHeaders = {
  readonly "Idempotency-Key"?: never;
};
type Preparing = {
  type: "preparing";
  turnId: string;
};
type StringList = string[] | null;
type BillingFormat = "categories" | "ledes";
type NullableText = string | null;
type Refusals<C extends string, D extends string, U> = Record<
  400 | 401 | 402 | 403 | 404 | 409 | 413 | 426 | 428 | 429 | 500 | 502 | 503,
  Refusal<C, D, U>
> & { 422: InvalidRequest | Refusal<C, D, U> };

// The comparison is exact: an intersection differs from the same flat object.
type Flat<T> = { [K in keyof T]: T[K] };

type Refusal<
  AdditionalCode extends string,
  AdditionalDiagnosticCode extends string,
  AdditionalRefusalFields,
> = Flat<
  AdditionalRefusalFields &
    ReleasedRefusal<AdditionalCode, AdditionalDiagnosticCode>
>;

type ReleasedRefusal<
  AdditionalCode extends string,
  AdditionalDiagnosticCode extends string,
> = {
  providerDiagnostic?: Diagnostic<AdditionalDiagnosticCode>;
  code?: ReleasedCode | AdditionalCode;
  message: string;
  hint?: string;
  clause?: {
    slotKey: string;
    id?: string;
    name?: string;
  };
  contactUrl?: string;
  retryable?: boolean;
  retryAfterMs?: number;
  issues?: Issue[];
  workspaceId?: string;
  reason?: string;
  required?: number;
  available?: number;
  confirmation?: {
    estimatedUnits: number;
    availableUnits: number;
  };
  error?: string;
  claim?: {
    user_code: string;
    verification_uri: string;
    verification_uri_complete: string;
    expires_in: number;
    interval: number;
  };
  registration_id?: string;
  registration_type?: string;
  claim_url?: string;
  claim_token?: string;
  claim_token_expires?: string;
  post_claim_scopes?: string[];
  requiredFields?: {
    path: string;
    label: NullableText;
    inputType: string;
    options: StringList;
  }[];
  matters?: {
    id: string;
    name: string;
  }[];
  attachments?: {
    attachmentId: string;
    fileName: string;
  }[];
};
type PhoneKind = "fax" | "home" | "mobile" | "office" | "other";
type Monitoring = "excluded" | "included";
type Transcript<OpenValue> = {
  type: "transcript";
  turnId: string;
  resumeSnapshot?: ResumeSnapshot<OpenValue>;
};
type Language =
  | "ar"
  | "cs"
  | "de"
  | "en"
  | "es"
  | "et"
  | "fr"
  | "hu"
  | "lt"
  | "lv"
  | "pl"
  | "pt-BR"
  | "sk"
  | null;
type Running = {
  type: "running";
  turnId: string;
  runId: string;
};
type Year = {
  precision: "year";
  year: number;
};
type Issue = {
  path: string;
  code?: string;
  message: string;
  reason?:
    | "ambiguous"
    | "conflict"
    | "expired_cursor"
    | "foreign_cursor"
    | "malformed_cursor"
    | "missing"
    | "not_admitted"
    | "out_of_range"
    | "too_long"
    | "unknown_parameter"
    | "unrecognized"
    | "wrong_type";
};
type JsonValue =
  number | string | JsonValue[] | JsonObject | false | true | null;
type InvalidRequest = {
  code: "validation";
  message: string;
  issues: {
    field: string;
    constraint: "invalid" | "maxBytes" | "maxLength" | "minLength" | "required";
    limit?: number;
  }[];
};
type Day = {
  precision: "day";
  year: number;
  month: number;
  day: number;
};
// The released upstream interrupt protocol leaves these two dictionaries open.
type InterruptData<OpenValue> = Record<string, OpenValue>;
type ResumeSnapshot<OpenValue> = {
  resumeState: {
    threadId: string;
    runId: string;
  };
  pendingInterrupts?: {
    subagentRunId?: string;
    id: string;
    reason: string;
    message?: string;
    toolCallId?: string;
    responseSchema?: InterruptData<OpenValue>;
    expiresAt?: string;
    metadata?: InterruptData<OpenValue>;
  }[];
};
type Month = {
  precision: "month";
  year: number;
  month: number;
};
type Diagnostic<AdditionalDiagnosticCode extends string> = {
  provider: string;
  code: DiagnosticCode | AdditionalDiagnosticCode;
  message: string;
};
type DiagnosticCode =
  | "ai_config_anthropic_key_disabled"
  | "ai_config_anthropic_no_credits"
  | "ai_config_anthropic_organization_restricted"
  | "ai_config_anthropic_subscription_token"
  | "ai_config_anthropic_workspace_required"
  | "ai_config_azure_model_not_enabled"
  | "ai_config_bedrock_model_not_enabled"
  | "ai_config_google_api_not_enabled"
  | "ai_config_google_key_restricted"
  | "ai_config_openai_insufficient_quota"
  | "ai_config_openai_project_organization_mismatch"
  | "ai_config_openrouter_no_credits"
  | null;
export type ReleasedCode =
  | "CHAT_CONNECTOR_NOT_CONNECTED"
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
  | "PUBLIC_READ_TIMEOUT"
  | "QUOTE_DECISION_UNREADABLE"
  | "access_denied"
  | "access_unavailable"
  | "account_access_unavailable"
  | "account_already_linked_to_different_user"
  | "account_deletion_otp_expired"
  | "account_deletion_otp_invalid"
  | "account_deletion_sole_owner"
  | "account_deletion_task_reassignment_invalid"
  | "account_deletion_task_reassignment_limit_exceeded"
  | "account_export_account_missing"
  | "account_export_download_unavailable"
  | "account_export_request_limited"
  | "account_hook_binding_conflict"
  | "account_not_linked"
  | "account_ownership_conflict"
  | "account_selection_required"
  | "action_admission_configuration_incomplete"
  | "action_admission_lease_lost"
  | "action_admission_org_state_unreadable"
  | "action_concurrency_busy"
  | "action_feature_disabled"
  | "action_not_enabled"
  | "action_period_exhausted"
  | "advance_deducted"
  | "advance_deduction_refused"
  | "agent_run_anonymized_refusal"
  | "agent_run_refused"
  | "ai-column-input-required"
  | "ai_client_access_actor_not_permitted"
  | "ai_client_access_member_not_found"
  | "ai_client_access_not_allowed"
  | "ai_config_anthropic_key_disabled"
  | "ai_config_anthropic_no_credits"
  | "ai_config_anthropic_organization_restricted"
  | "ai_config_anthropic_subscription_token"
  | "ai_config_anthropic_workspace_required"
  | "ai_config_azure_model_not_enabled"
  | "ai_config_bedrock_model_not_enabled"
  | "ai_config_decision_invalid"
  | "ai_config_decision_validation_failed"
  | "ai_config_google_api_not_enabled"
  | "ai_config_google_key_restricted"
  | "ai_config_model_invalid"
  | "ai_config_openai_insufficient_quota"
  | "ai_config_openai_project_organization_mismatch"
  | "ai_config_openrouter_no_credits"
  | "ai_config_provider_invalid"
  | "ai_config_provider_unavailable"
  | "ai_config_provider_validation_failed"
  | "ai_config_stored_unreadable"
  | "ai_deadline_exceeded"
  | "ai_empty_completion"
  | "ai_local_runner_actions_unchecked"
  | "ai_local_runner_approvals_unavailable"
  | "ai_local_runner_failed"
  | "ai_local_runner_folder_not_approved"
  | "ai_local_runner_folder_unavailable"
  | "ai_local_runner_harness_unavailable"
  | "ai_local_runner_limit_reached"
  | "ai_local_runner_lost"
  | "ai_local_runner_model_unavailable"
  | "ai_local_runner_needs_login"
  | "ai_local_runner_network_policy_unavailable"
  | "ai_local_runner_no_computer"
  | "ai_local_runner_not_reached"
  | "ai_local_runner_reasoning_effort_unavailable"
  | "ai_local_runner_relinked"
  | "ai_local_runner_restoring"
  | "ai_local_runner_tools_unavailable"
  | "ai_local_runner_turn_too_large"
  | "ai_local_runner_unavailable"
  | "ai_loop_detected"
  | "ai_managed_provider_unavailable"
  | "ai_member_assignment_required"
  | "ai_model_unavailable"
  | "ai_money_column_unavailable"
  | "ai_output_incomplete"
  | "ai_output_invalid"
  | "ai_output_moderated"
  | "ai_own_key_required"
  | "ai_prompt_blocked"
  | "ai_provider_billing"
  | "ai_provider_credentials_rejected"
  | "ai_provider_stream_incomplete"
  | "ai_provider_task_unsupported"
  | "ai_provider_unavailable"
  | "ai_quota_exhausted"
  | "ai_role_not_configured"
  | "ai_turn_too_large"
  | "ai_unknown"
  | "already_reviewed"
  | "already_undone"
  | "analysis_disabled"
  | "annotation_file_encrypted"
  | "annotation_file_not_pdf"
  | "annotation_page_missing"
  | "annotation_page_without_text"
  | "annotation_quote_mismatch"
  | "anonymization_failed"
  | "anonymized_tool_media_refusal"
  | "answer_incomplete"
  | "attachment_required"
  | "audio_too_large"
  | "audio_too_long"
  | "audio_unreadable"
  | "author_required"
  | "auto_connect_issuer_limit_reached"
  | "auto_connect_issuer_not_found"
  | "bedrock_image_invalid"
  | "billing_arrangement_stale"
  | "billing_cap_below_reserved"
  | "billing_cap_exceeded"
  | "billing_code_exists"
  | "billing_code_limit_reached"
  | "billing_code_not_found"
  | "billing_code_referenced"
  | "billing_currency_mismatch"
  | "billing_draft_consent_required"
  | "billing_draft_context_too_large"
  | "billing_draft_matter_unavailable"
  | "billing_draft_mode_changed"
  | "billing_draft_time_entry_not_permitted"
  | "billing_drafts_off"
  | "boundary-refusal"
  | "browser_download_no_chat"
  | "browser_download_not_pdf"
  | "browser_download_not_stored"
  | "browser_download_rejected"
  | "browser_download_unreadable"
  | "browser_site_grant_limit_reached"
  | "browser_site_grant_not_https"
  | "budget-exceeded"
  | "cancelled"
  | "capability_mismatch"
  | "category_limit_reached"
  | "category_not_found"
  | "cell_override_absent"
  | "chat_active_file_no_text"
  | "chat_active_file_too_large"
  | "chat_agent_runs_disabled"
  | "chat_attachment_no_text"
  | "chat_attachment_unsupported"
  | "chat_command_conflict"
  | "chat_command_id_invalid"
  | "chat_command_replayed"
  | "chat_continuation_rejected"
  | "chat_document_unsupported"
  | "chat_edit_history_changed"
  | "chat_edit_target_missing"
  | "chat_edit_target_not_user_message"
  | "chat_edit_turn_running"
  | "chat_history_changed"
  | "chat_limit_reminder_unavailable"
  | "chat_message_empty"
  | "chat_prompt_required"
  | "chat_queue_full"
  | "chat_queue_sender_full"
  | "chat_queued_ahead"
  | "chat_share_already_participant"
  | "chat_share_cowork_unavailable_for_local_run"
  | "chat_share_invitee_is_owner"
  | "chat_share_invitee_lacks_matter_access"
  | "chat_share_invitee_not_member"
  | "chat_share_limit_reached"
  | "chat_share_local_run_unavailable_while_coworking"
  | "chat_share_matter_share_cannot_be_left"
  | "chat_share_not_participant"
  | "chat_share_not_queued_message_sender"
  | "chat_share_not_shared_with_matter"
  | "chat_share_not_turn_sender"
  | "chat_share_owner_only"
  | "chat_share_rewrite_too_long"
  | "chat_share_rewrite_while_queued"
  | "chat_share_scope_locked"
  | "chat_share_thread_has_no_matter"
  | "chat_share_turn_running"
  | "chat_share_view_only"
  | "chat_thread_not_found"
  | "chat_thread_scope_mismatch"
  | "chat_tools_unsupported"
  | "chat_turn_awaiting_member"
  | "chat_turn_not_owned"
  | "chat_turn_running"
  | "chronology_too_large"
  | "claim_changed_during_recheck"
  | "claim_not_found"
  | "claim_review_actions_exhausted"
  | "claim_set_aside"
  | "clause_directives_invalid"
  | "clause_limit_reached"
  | "clause_version_limit_reached"
  | "client-disconnected"
  | "client_not_found"
  | "company_not_found"
  | "configuration_unavailable"
  | "conflict"
  | "conflict_check_decision_changed"
  | "conflict_check_review_required"
  | "conflict_check_write_required"
  | "connector-discovery"
  | "connector_tool_name_refusal"
  | "consent_required"
  | "contact_export_too_large"
  | "controller-busy"
  | "corpus_maintenance"
  | "correspondence_source_changed"
  | "credit_note_released_work"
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
  | "decision_not_found"
  | "deepl_key_rejected"
  | "deepl_quota_exceeded"
  | "desktop_account_mismatch"
  | "desktop_account_required"
  | "desktop_day_entries_too_many"
  | "desktop_device_mismatch"
  | "desktop_offline"
  | "desktop_proof_expired"
  | "desktop_proof_invalid"
  | "desktop_proof_replayed"
  | "desktop_update_required"
  | "dictation_vocabulary_full"
  | "disconnected"
  | "document_changed"
  | "document_encrypted"
  | "document_format_unsupported"
  | "document_too_large"
  | "document_unparseable"
  | "document_unresolved"
  | "docx_suggestions_pending_limit"
  | "domain_already_exists"
  | "domain_not_found"
  | "domain_verified_elsewhere"
  | "duplicate_document"
  | "duplicate_target_version"
  | "e_invoice_not_buildable"
  | "earlier_attachment_refusal"
  | "edit_session_open"
  | "element-not-found"
  | "email_confirmation_required"
  | "email_does_not_match"
  | "email_not_found"
  | "email_not_verified"
  | "email_unavailable"
  | "email_unsubscribe_link_invalid"
  | "empty-response"
  | "emptyBatch"
  | "encrypted_content"
  | "entity_check_cancelled"
  | "entity_limit_reached"
  | "entity_not_found"
  | "entity_read_only"
  | "entity_transfer_source_changed"
  | "entity_transfer_source_in_use"
  | "entity_transfer_source_limit"
  | "entity_transfer_source_referenced"
  | "entry_adjustment_forbidden"
  | "execution-failed"
  | "fact_extraction_enqueue_failed"
  | "failed"
  | "feature_prerequisite_not_enrolled"
  | "file_comparison_input_released"
  | "file_corrupted"
  | "file_empty"
  | "file_property_type_immutable"
  | "file_rejected"
  | "file_scan_failed"
  | "file_security_rejected"
  | "file_unreadable"
  | "filing_too_large"
  | "flat_fee_expenses"
  | "flat_fee_invoice_locked"
  | "folder_busy"
  | "folder_not_found"
  | "folder_shared"
  | "folio_collab_base_version_changed"
  | "folio_collab_checkpoint_changed"
  | "folio_collab_generation_changed"
  | "folio_collab_idempotency_key_reused"
  | "folio_collab_room_unreadable"
  | "folio_collab_seed_preparing"
  | "folio_collab_seed_unavailable"
  | "folio_collab_snapshot_recovery_conflict"
  | "folio_collab_snapshot_revision_changed"
  | "forbidden"
  | "format_validation_failed"
  | "future_date_worked"
  | "harness_cannot_steer"
  | "hosted_checkout_open"
  | "hosted_subscription_live"
  | "hosted_usage_not_configured"
  | "idempotency_in_progress"
  | "idempotency_key_reused"
  | "identity_not_allowed"
  | "image_input_unsupported"
  | "interaction_required"
  | "internal"
  | "internal_error"
  | "internal_server_error"
  | "invalid-command"
  | "invalidRecord"
  | "invalid_code"
  | "invalid_config"
  | "invalid_cursor"
  | "invalid_daily_target"
  | "invalid_date_range"
  | "invalid_date_worked"
  | "invalid_document_name_pattern"
  | "invalid_entry"
  | "invalid_entry_adjustments"
  | "invalid_idempotency_key"
  | "invalid_internal_timer"
  | "invalid_language"
  | "invalid_request"
  | "invalid_scope"
  | "invalid_time_locked_month"
  | "invalid_time_minimum_unit"
  | "invalid_time_zone"
  | "invalid_vocabulary"
  | "invoice_buyer_address_missing"
  | "invoice_buyer_name_missing"
  | "invoice_buyer_vat_id_missing"
  | "invoice_changed"
  | "invoice_correction_required"
  | "invoice_e_invoice_unavailable"
  | "invoice_email_failed"
  | "invoice_email_limit"
  | "invoice_exemption_reason_missing"
  | "invoice_export_advance_deduction_unsupported"
  | "invoice_export_empty"
  | "invoice_export_home_currency_vat"
  | "invoice_export_missing_seller"
  | "invoice_export_not_issued"
  | "invoice_export_too_many"
  | "invoice_issued_identity_locked"
  | "invoice_line_not_creditable"
  | "invoice_link_limited"
  | "invoice_link_unavailable"
  | "invoice_link_withdrawn"
  | "invoice_not_renderable"
  | "invoice_not_sendable"
  | "invoice_number_series_missing"
  | "invoice_original_missing"
  | "invoice_original_unavailable"
  | "invoice_participation_changed"
  | "invoice_removal_blocked"
  | "invoice_removal_changed"
  | "invoice_removal_reason_required"
  | "invoice_seller_address_missing"
  | "invoice_seller_logo_unreadable"
  | "invoice_seller_name_missing"
  | "invoice_seller_profile_missing"
  | "invoice_seller_register_entry_missing"
  | "invoice_seller_registration_id_missing"
  | "invoice_seller_tax_id_missing"
  | "invoice_seller_unavailable"
  | "invoice_seller_vat_id_missing"
  | "invoice_send_limit"
  | "invoice_send_state_changed"
  | "invoice_taxable_supply_date_missing"
  | "invoice_total_changed"
  | "issuer_mismatch"
  | "issuer_missing"
  | "language_unsupported"
  | "last_provider_while_required"
  | "legal_hold_active"
  | "legal_hold_not_found"
  | "legal_hold_reason"
  | "legal_hold_reason_required"
  | "legal_hold_target_not_found"
  | "legal_source_document_too_large"
  | "legal_source_entity_limit_reached"
  | "legal_source_file_property_missing"
  | "legal_source_structural_repair_required"
  | "letterhead_not_applied"
  | "library_collection_cycle"
  | "library_collection_depth_exceeded"
  | "library_collection_not_found"
  | "library_edition_not_found"
  | "library_section_not_found"
  | "library_source_empty"
  | "library_unsupported_source_format"
  | "library_work_not_found"
  | "limiter_store_unavailable"
  | "list_column_limit_reached"
  | "list_column_overflow"
  | "list_not_found"
  | "list_or_document_not_found"
  | "list_too_many_facts"
  | "local_run_anonymized_refusal"
  | "local_run_approvals_above_limit"
  | "local_run_conflicting_run_mode"
  | "local_run_folder_unavailable"
  | "local_run_organization_off"
  | "local_run_unavailable"
  | "login_required"
  | "matter_cannot_store_documents"
  | "matter_contact_capacity_exceeded"
  | "matter_contact_capacity_reached"
  | "matter_deadline_date_outside_calendar"
  | "matter_deadline_document_not_found"
  | "matter_deadline_document_text_unavailable"
  | "matter_deadline_limit_reached"
  | "matter_deadline_not_found"
  | "matter_deadline_not_proposed"
  | "matter_deadline_period_out_of_range"
  | "matter_deadline_provision_not_found"
  | "matter_deadline_provision_unchecked"
  | "matter_deadline_quote_not_found"
  | "matter_deadline_trigger_date_invalid"
  | "matter_reference_retired"
  | "matter_steward_handover_required"
  | "matter_visibility_widening_unconfirmed"
  | "max_tokens"
  | "mcp_authorization_approval_required"
  | "mcp_oauth_binding_invalid"
  | "mcp_oauth_client_auth_unsupported"
  | "mcp_oauth_client_metadata_rejected"
  | "mcp_oauth_code_grant_unsupported"
  | "mcp_oauth_discovery_failed"
  | "mcp_oauth_discovery_timeout"
  | "mcp_oauth_invalid_grant"
  | "mcp_oauth_redirect_uri_refused"
  | "mcp_oauth_refresh_refused"
  | "mcp_oauth_registration_refused"
  | "mcp_oauth_registration_unusable"
  | "member_billing_access_member_not_found"
  | "member_in_other_organizations"
  | "member_not_enrolled"
  | "member_not_found"
  | "member_removal_busy"
  | "member_role_outranks"
  | "member_unavailable"
  | "missing_file_field"
  | "missing_scope"
  | "model_output_invalid"
  | "name_search_unsupported"
  | "narrative_required"
  | "navigation-failed"
  | "needs-member"
  | "no-controlled-tab"
  | "no_callback_url"
  | "no_checkpoint"
  | "no_code"
  | "no_digital_copy"
  | "no_filings"
  | "no_run"
  | "no_speech"
  | "nonce_binding_missing"
  | "not_approver"
  | "not_found"
  | "not_newest"
  | "not_submitted"
  | "not_taken"
  | "notification_preferences_account_missing"
  | "oauth_provider_not_found"
  | "organization_access_state_required"
  | "organization_audit_export_forbidden"
  | "organization_data_box_limit_reached"
  | "organization_data_boxes_changed"
  | "organization_evaluation_limit_reached"
  | "organization_group_invalid_cursor"
  | "organization_group_member_not_found"
  | "organization_group_name_taken"
  | "organization_group_not_found"
  | "organization_member_capacity_below_members"
  | "organization_member_capacity_reached"
  | "organization_slug_conflict"
  | "organization_slug_update_failed"
  | "outbound_action_invalid"
  | "outbound_action_not_confirmable"
  | "outbound_action_not_found"
  | "outbound_action_unavailable"
  | "outcome-unknown"
  | "outside_edit_window"
  | "own_two_factor_reset"
  | "owner-lost"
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
  | "permission-denied"
  | "permission_denied"
  | "persistence"
  | "playbook_scope_unresolved"
  | "preview_unavailable"
  | "previous_version_not_found"
  | "professional_use_acceptance_required"
  | "professional_use_statement_outdated"
  | "properties_limit_reached"
  | "provider-error"
  | "provider_error"
  | "provider_key_rejected"
  | "provider_not_found"
  | "provider_rate_limited"
  | "provider_refused"
  | "provider_unavailable"
  | "public_country_unavailable"
  | "publisher_window_inconsistent"
  | "queued_message_changed"
  | "queued_message_id_changed"
  | "queued_message_inline_file"
  | "queued_message_invalid"
  | "queued_message_not_due"
  | "queued_message_not_found"
  | "queued_message_sent"
  | "rate_entry_activity_code_not_found"
  | "rate_entry_invalid_range"
  | "rate_entry_limit_reached"
  | "rate_entry_overlap"
  | "rate_entry_selector_conflict"
  | "rate_entry_user_not_member"
  | "rate_limited"
  | "rate_table_currency_changed"
  | "rate_table_default_in_use"
  | "rate_table_default_required"
  | "rate_table_limit_reached"
  | "rate_table_not_found"
  | "rate_table_rate_out_of_range"
  | "reader_answer_anchor_mismatch"
  | "recording_transcription_in_progress"
  | "recording_unsupported"
  | "redirected"
  | "registry_configuration_required"
  | "registry_credentials_rejected"
  | "registry_request_failed"
  | "registry_secret_storage_unavailable"
  | "replay-state-unknown"
  | "request_aborted"
  | "return_comment_required"
  | "run_active_limit_reached"
  | "run_daily_limit_reached"
  | "run_full"
  | "run_on_another_computer"
  | "running_timer"
  | "same_version"
  | "saved_search_not_found"
  | "scim_operation_failed"
  | "scim_token_limit_reached"
  | "scim_token_not_found"
  | "search_history_country_clear_pending"
  | "search_history_country_unclassifiable"
  | "search_index_unavailable"
  | "seat_limit_reached"
  | "seller_logo_empty_drawing"
  | "seller_logo_external_reference"
  | "seller_logo_oversized_image"
  | "seller_logo_unreadable_image"
  | "seller_logo_unreadable_svg"
  | "seller_logo_unsupported_type"
  | "seller_logo_upload_unavailable"
  | "seller_profile_not_found"
  | "send_refused"
  | "sensitive-field"
  | "seqConflict"
  | "server_error"
  | "service_unavailable"
  | "session_hook_user_conflict"
  | "several_folders"
  | "sharepoint_access_denied"
  | "sharepoint_access_warning_unconfirmed"
  | "sharepoint_account_refused"
  | "sharepoint_already_linked"
  | "sharepoint_conflict_awaiting_pull"
  | "sharepoint_conflict_not_comparable"
  | "sharepoint_conflict_not_found"
  | "sharepoint_conflict_version_deleted"
  | "sharepoint_destination_denied"
  | "sharepoint_file_too_large"
  | "sharepoint_invalid_cursor"
  | "sharepoint_invalid_file_name"
  | "sharepoint_link_changed"
  | "sharepoint_local_version_unsynced"
  | "sharepoint_name_taken"
  | "sharepoint_no_file_content"
  | "sharepoint_not_a_file"
  | "sharepoint_not_connected"
  | "sharepoint_not_found"
  | "sharepoint_not_linked"
  | "sharepoint_not_synced"
  | "sharepoint_quota_exceeded"
  | "sharepoint_reconnect_required"
  | "sharepoint_remote_changed"
  | "sharepoint_remote_deleted"
  | "sharepoint_remote_locked"
  | "sharepoint_sync_unavailable"
  | "sharepoint_throttled"
  | "sharepoint_write_not_granted"
  | "signup_disabled"
  | "site_note_email"
  | "site_note_not_https"
  | "site_note_personal_data"
  | "site_note_secret"
  | "site_note_site_limit_reached"
  | "site_note_unknown"
  | "site_note_unsafe_text"
  | "site_note_url_query"
  | "skill_export_too_large"
  | "skill_from_chat_anonymized_thread"
  | "skill_from_chat_empty_thread"
  | "skill_from_chat_local_run_thread"
  | "skill_from_chat_thread_not_found"
  | "skill_from_chat_withdrawn"
  | "skill_install_failed"
  | "skill_name_conflict"
  | "skill_package_file_changed"
  | "skill_package_file_missing"
  | "skill_package_format_unsupported"
  | "skill_package_manifest_invalid"
  | "skill_package_skill_not_found"
  | "skill_package_too_large"
  | "skill_proposal_already_decided"
  | "skill_proposal_base_changed"
  | "skill_proposal_comments_required"
  | "skill_proposal_comments_too_many"
  | "skill_proposal_not_found"
  | "skill_proposal_not_submitted"
  | "skill_proposal_self_review"
  | "skill_resource_path_invalid"
  | "skill_resource_text_unreadable"
  | "skill_resource_too_large"
  | "skill_resource_too_large_for_ai"
  | "skill_source_unreachable"
  | "skill_team_limit_reached"
  | "skill_user_limit_reached"
  | "source_changed"
  | "source_restricted"
  | "source_version_not_found"
  | "sso_account_link_unavailable"
  | "sso_browser_mismatch"
  | "sso_domain_dns_failed"
  | "sso_email_domain_not_allowed"
  | "sso_email_unverified"
  | "sso_members_not_signed_in"
  | "sso_nonce_mismatch"
  | "sso_oidc_fetch_failed"
  | "sso_oidc_invalid_document"
  | "sso_oidc_invalid_url"
  | "sso_oidc_issuer_mismatch"
  | "sso_oidc_unsupported_issuer"
  | "sso_protocol_unavailable"
  | "sso_provider_replaced"
  | "sso_provider_required"
  | "sso_saml_metadata_fetch_failed"
  | "sso_saml_metadata_invalid_document"
  | "sso_saml_metadata_invalid_url"
  | "sso_sign_in_failed"
  | "sso_sign_in_required"
  | "sso_unavailable"
  | "stale-controller"
  | "stale-snapshot"
  | "staleTerm"
  | "state_mismatch"
  | "state_not_found"
  | "statute_list_sort_needs_year"
  | "step_content_conflict"
  | "step_content_invalid"
  | "step_not_awaited"
  | "step_window_closed"
  | "stream_incomplete"
  | "style_set_cleanup_pending"
  | "tab-changed"
  | "tab-closed"
  | "tab-limit-reached"
  | "target_file_not_found"
  | "temporarily_unavailable"
  | "text_withdrawn"
  | "third_party_boundary_refusal"
  | "thread_busy"
  | "time_entry_invoiced"
  | "time_entry_limit"
  | "time_entry_narrative_input_required"
  | "time_entry_rate_required"
  | "time_entry_selection_changed"
  | "time_entry_timekeeper_required"
  | "time_period_locked"
  | "time_report_too_large"
  | "timed-out"
  | "timed_out"
  | "timeout"
  | "timer_admin_required"
  | "timer_completion_changed"
  | "timer_matter_inaccessible"
  | "timer_matter_required"
  | "timer_not_running"
  | "timer_original_entry_changed"
  | "timer_original_entry_inaccessible"
  | "timer_owner_unavailable"
  | "too_long"
  | "too_many_entries"
  | "too_many_unbilled_items"
  | "tool_requires_anonymization"
  | "transcript_document_too_large"
  | "transcript_folder_removed"
  | "transcript_folder_required"
  | "transcript_matter_entity_limit_reached"
  | "transcript_matter_file_property_missing"
  | "transcription_failed"
  | "transcription_model_unavailable"
  | "transcription_vocabulary_unsupported"
  | "translation_failed"
  | "tree_parent_cycle"
  | "turn_not_running"
  | "two_factor_actor_not_permitted"
  | "two_factor_enabler_not_covered"
  | "two_factor_setup_required"
  | "unable_to_create_session"
  | "unable_to_create_user"
  | "unable_to_get_user_info"
  | "unable_to_link_account"
  | "unable_to_update_account"
  | "unauthorized_client"
  | "unpriced"
  | "unsupported-input"
  | "unsupported-page"
  | "unsupported_format"
  | "unsupported_response_type"
  | "unsupported_review_markup"
  | "upload_matter_entity_limit_reached"
  | "upload_not_found"
  | "upload_target_invalid"
  | "upstream_unavailable"
  | "usage_confirmation_required"
  | "usage_limit_exceeded"
  | "user_hook_selection_conflict"
  | "user_not_found"
  | "validation"
  | "validation_error"
  | "validation_failed"
  | "vat_payer_requires_vat_id"
  | "vat_rate_missing"
  | "verification_decision_model_unavailable"
  | "verification_document_no_text"
  | "verification_not_found"
  | "verification_numbering_unclear"
  | "verification_paragraphs_empty"
  | "verification_paragraphs_not_found"
  | "version_conflict"
  | "workspace_not_active"
  | "wrong_status";
