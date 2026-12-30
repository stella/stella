import { panic } from "better-result";

import { USER_OWNED_TABLE_NAMES } from "./user-owned-tables.gen";
import type { UserOwnedTableName } from "./user-owned-tables.gen";

const ACCOUNT_EXPORT_EXEMPT_REASON = {
  clientEncrypted: "client-only encrypted envelope",
  noUserContent: "no user content",
  derived: "derived/cache",
  security: "security artifact",
  organization: "org-owned",
} as const;
type AccountExportDisposition =
  | { type: "exported" }
  // Rows that travel inside another exported table's records.
  | { type: "nested"; within: UserOwnedTableName }
  // What a legal hold keeps of an exported table, exported as that table's own
  // rows (`kept-rows.ts`): the archive does not name this one.
  | { type: "kept"; of: UserOwnedTableName }
  | {
      type: "exempt";
      reason: (typeof ACCOUNT_EXPORT_EXEMPT_REASON)[keyof typeof ACCOUNT_EXPORT_EXEMPT_REASON];
    };

// Actor-attribution FKs on shared legal records do not confer personal ownership.
// Mixed tables export only their private subset, enforced by the page owner.
export const ACCOUNT_EXPORT_REGISTRY = {
  organization_creation_requests: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.derived,
  },
  account: { type: "exempt", reason: ACCOUNT_EXPORT_EXEMPT_REASON.security },
  account_audit_logs: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  account_deletion_remainders: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  account_deletion_requests: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  account_exports: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.derived,
  },
  action_cost_records: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.derived,
  },
  agent_delegation: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  agent_registration: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  agent_skill_comments: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  // The drafts of a person's private skills travel with their agent_skills row.
  agent_skill_draft_files: { type: "nested", within: "agent_skills" },
  agent_skill_drafts: { type: "nested", within: "agent_skills" },
  agent_skill_law_member_settings: { type: "exported" },
  agent_skill_grants: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  agent_skill_proposals: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  agent_skill_revisions: { type: "exported" },
  agent_skills: { type: "exported" },
  ai_memories: { type: "exported" },
  anonymization_allowlist_entries: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  anonymization_blacklist_entries: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  apikey: { type: "exempt", reason: ACCOUNT_EXPORT_EXEMPT_REASON.security },
  bilingual_translation_runs: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  billing_draft_user_settings: { type: "exported" },
  case_law_matter_links: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  legislation_matter_links: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  matter_deadlines: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  case_law_research_columns: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  cell_metadata: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  chat_message_revisions: { type: "exported" },
  chat_messages: { type: "exported" },
  chat_subagent_runs: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.derived,
  },
  chat_secrets: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  chat_agent_permissions: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  chat_browser_site_grants: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  // A retry key of a send or answer the member made: ids only, kept a day.
  chat_command_receipts: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.noUserContent,
  },
  chat_limit_reminders: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.noUserContent,
  },
  // Why a thread's queue waits: no content of the member's.
  chat_queue_holds: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.noUserContent,
  },
  // A message the member wrote and queued: their content before it is sent.
  chat_queued_messages: { type: "exported" },
  // One that left the queue unsent and that a legal hold retains.
  chat_kept_queued_messages: { type: "kept", of: "chat_queued_messages" },
  // The member's own notes about how websites work.
  chat_browser_site_notes: { type: "exported" },
  // The member's own read marker and pin of threads shared with them: ids
  // and timestamps, no content of the member's.
  chat_thread_reader_states: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.noUserContent,
  },
  // What a rewrite of a shared thread replaced, kept with that thread as its
  // record for everyone it is shared with: work shared in the organization.
  // A personal-thread export carries the thread's messages as they stand,
  // not the rewrite history its sharing kept, even when the member owns it.
  chat_message_rewrites: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  // Who else may read a thread: ids and a role, no content of the member's.
  chat_thread_shares: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.noUserContent,
  },
  chat_threads: { type: "exported" },
  chat_tool_grants: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  chat_turns: { type: "exempt", reason: ACCOUNT_EXPORT_EXEMPT_REASON.derived },
  clause_versions: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  clauses: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  clipboard_pin_envelopes: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.clientEncrypted,
  },
  // The firm's compliance record about third parties; the runner and the
  // decider are attribution on it, not the account's own content.
  conflict_checks: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  contact_extraction_uploads: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  contact_import_requests: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  contacts: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  correspondence: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  correspondence_allowed_senders: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  correspondence_filers: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  desktop_edit_handoffs: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  desktop_edit_sessions: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  desktop_presence: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.derived,
  },
  desktop_runners: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.derived,
  },
  desktop_time_entry_batches: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.derived,
  },
  dictation_learned_fixes: { type: "exported" },
  dictation_vocabulary_terms: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  document_processing_runs: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.derived,
  },
  document_review_finding_decisions: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  document_review_findings: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  document_review_runs: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.derived,
  },
  document_translation_runs: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.derived,
  },
  recording_transcription_runs: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.derived,
  },
  docx_suggestions: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  entities: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  entity_views: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  expenses: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  extraction_runs: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.derived,
  },
  feature_enrolments: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.noUserContent,
  },
  feedback_reports: { type: "exported" },
  file_chat_threads: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  file_comparison_uploads: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  flow_definitions: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  folio_collab_contributions: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  folio_collab_room_tokens: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  folio_collab_rooms: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  infosoud_tracked_cases: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  invitation: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  invoice_sends: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  legal_list_claim_review_events: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  legal_list_fact_details: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  legal_list_generation_runs: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  comment_mentions: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  document_comment_mentions: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  comments: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  legal_list_item_comments: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  legal_list_item_reviews: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  legal_list_item_source_decisions: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  legal_list_item_sources: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  legal_list_items: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  legal_list_source_documents: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  legal_list_verification_read_receipts: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  legal_list_verification_runs: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  legal_lists: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  legal_reader_annotations: { type: "exported" },
  legal_reader_answers: { type: "exported" },
  // Organization-wide internal library catalog metadata; user reference records creator/uploader attribution only.
  library_editions: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  library_editorial_coverages: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  library_collection_works: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  library_collections: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  library_source_files: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  // Counted uses of the organization's library items; the item rows are the
  // organization's, and nothing shows who used what.
  library_usage_events: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  library_works: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  matter_inbound_addresses: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  mcp_oauth_state: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  mcp_user_connections: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  mcp_web_handoff: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  member: { type: "exported" },
  // Which work rows a person put off, saw or passed on.
  inbox_item_marks: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  // Which tasks the member silenced: ids and a time, no content of theirs.
  notification_mutes: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.noUserContent,
  },
  notifications: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.derived,
  },
  oauth_access_token: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  oauth_client: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  oauth_consent: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  oauth_grant_revocations: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  oauth_refresh_token: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  organization_data_exports: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.derived,
  },
  organization_groups: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  organization_group_members: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  organization_professional_use_acceptances: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  organization_tool_credentials: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  // Confirmation envelopes bind encrypted previews to an actor and approval hash.
  outbound_actions: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  pdf_signing_sessions: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  pending_uploads: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  playbook_definition_versions: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  playbook_definitions: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  push_devices: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  timer_activity_devices: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  rate_entries: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.derived,
  },
  report_exports: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.derived,
  },
  request_idempotency_receipts: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.derived,
  },
  sanctions_contact_matches: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  saved_searches: { type: "exported" },
  skill_blind_tests: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  skill_builds: { type: "exported" },
  saved_time_narratives: { type: "exported" },
  search_history_entries: { type: "exported" },
  search_history_country_clears: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  search_history_owners: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.derived,
  },
  search_history_tombstones: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  session: { type: "exempt", reason: ACCOUNT_EXPORT_EXEMPT_REASON.security },
  sharepoint_connections: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  sharepoint_file_links: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  sharepoint_oauth_state: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  sharepoint_push_attempts: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  sharepoint_sync_conflicts: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  sharepoint_write_runs: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  signal_events: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  signals: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  // An organization's identity provider; `user_id` records who registered it.
  sso_provider: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  // Organization DNS domain verification claim; `created_by` records who added it.
  organization_sso_domain: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  // A Claude issuer the organization trusts for auto-connect; `created_by`
  // records who added it.
  organization_trusted_issuer: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  scim_identity_tombstone: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  scim_subject: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  scim_user: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  scim_projection_grant: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  security_email_log: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.security,
  },
  // Pending SSO membership requests awaiting admin review.
  organization_sso_pending_member: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  style_sets: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  task_assignees: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  template_chat_threads: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  template_fills: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  chat_run_on_user_choices: { type: "exported" },
  citation_style_user_choices: { type: "exported" },
  template_lookup_format_user_defaults: { type: "exported" },
  template_persistence_requests: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  template_recipes: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  template_versions: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  templates: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  time_entries: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  time_entry_suggestions: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.derived,
  },
  time_entry_timer_states: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.derived,
  },
  time_timer_confirmations: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.derived,
  },
  time_timers: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  two_factor: { type: "exempt", reason: ACCOUNT_EXPORT_EXEMPT_REASON.security },
  unsaved_document_copies: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  usage_allocations: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.derived,
  },
  usage_events: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.derived,
  },
  usage_lane_counters: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.derived,
  },
  usage_seat_assignments: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  user: { type: "exported" },
  user_files: { type: "exported" },
  user_professional_use_acceptances: { type: "exported" },
  waiting_extraction_starts: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.noUserContent,
  },
  work_obligation_events: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  work_obligations: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  workspace_members: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
  workspace_view_templates: { type: "exported" },
  workspaces: {
    type: "exempt",
    reason: ACCOUNT_EXPORT_EXEMPT_REASON.organization,
  },
} as const satisfies Record<UserOwnedTableName, AccountExportDisposition>;

type AccountExportRegistry = typeof ACCOUNT_EXPORT_REGISTRY;
export type ExportedAccountTableName = {
  [
    Table in UserOwnedTableName
  ]: AccountExportRegistry[Table]["type"] extends "exported" ? Table : never;
}[UserOwnedTableName];

const isExported = (
  table: UserOwnedTableName,
): table is ExportedAccountTableName =>
  ACCOUNT_EXPORT_REGISTRY[table].type === "exported";
export const EXPORTED_ACCOUNT_TABLE_NAMES =
  USER_OWNED_TABLE_NAMES.filter(isExported);

type AssertAccountExportRegistryOptions = {
  tableNames: readonly string[];
  registry: Readonly<Record<string, AccountExportDisposition>>;
  projections: Readonly<Record<string, unknown>>;
};
export const assertAccountExportRegistry = ({
  tableNames,
  registry,
  projections,
}: AssertAccountExportRegistryOptions): void => {
  const schemaNames = new Set(tableNames);
  for (const table of schemaNames) {
    if (!Object.hasOwn(registry, table)) {
      panic(`Account export disposition missing: ${table}`);
    }
  }
  for (const [table, disposition] of Object.entries(registry)) {
    if (!schemaNames.has(table)) {
      panic(`Account export disposition has no user table: ${table}`);
    }
    if (
      (disposition.type === "exported") !==
      Object.hasOwn(projections, table)
    ) {
      panic(
        `Account export projection does not match its disposition: ${table}`,
      );
    }
  }
  for (const table of Object.keys(projections)) {
    if (!Object.hasOwn(registry, table)) {
      panic(`Account export projection has no disposition: ${table}`);
    }
  }
};
