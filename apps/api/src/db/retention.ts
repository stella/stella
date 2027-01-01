export type TableRetention =
  { ttlColumn: string; sweeper: string } | { boundedBy: string };

export const TABLE_RETENTION = {
  organization_creation_requests: {
    boundedBy:
      "One account-owned creation receipt per idempotency key, cascade-deleted with its account or created organization.",
  },
  request_idempotency_receipts: {
    ttlColumn: "claimed_at",
    sweeper: "requests.sweepReceipts",
  },
  contact_extraction_uploads: {
    ttlColumn: "expires_at",
    sweeper: "contacts.sweepExtractionUploads",
  },
  desktop_time_entry_batches: {
    boundedBy:
      "One receipt per authenticated account, organization and idempotency key; cascade-deleted with its account or organization.",
  },
  time_timers: {
    boundedBy:
      "Member timers are removed on confirmation or discard, or when the member leaves, and cascade-deleted with the account or organization.",
  },
  time_timer_confirmations: {
    boundedBy:
      "One receipt per timer that became a time entry; cascade-deleted with the account or organization.",
  },
  time_entries: {
    boundedBy: "Matter-owned billing history, deleted with its matter.",
  },
  desktop_device_proof_replays: {
    ttlColumn: "expires_at",
    sweeper: "pruneDesktopProofReceipts",
  },
  mcp_user_connections: {
    boundedBy:
      "One saved connection per organization, account and connector; cascade-deleted with any owner.",
  },
  user_files: {
    boundedBy:
      "One row per file a member attached to, or a local run handed back in, a chat thread; deleted with its thread and cascade-deleted with its account.",
  },
  chat_kept_queued_messages: {
    boundedBy:
      "One row per queued message that ended while a legal hold retained its chat; the account-deletion finish run deletes the chat's rows once no hold does, and they are cascade-deleted with the thread.",
  },
  chat_subagent_runs: {
    ttlColumn: "updated_at",
    sweeper: "chat.sweepSubagentRuns",
  },
  sharepoint_write_runs: {
    ttlColumn: "finished_at",
    sweeper: "sharepoint.reconcileWriteRuns",
  },
  chat_thread_search_documents: {
    boundedBy:
      "One row per chat thread, rewritten after an edit of the thread; cascade-deleted with the thread, whichever deletion takes it.",
  },
  chat_message_search_documents: {
    boundedBy:
      "One row per chat message, rewritten with its thread's row; cascade-deleted with the message or the thread.",
  },
  chat_secrets: {
    boundedBy:
      "One receipt per thread tool call, cascade-deleted with its thread; encrypted payloads expire through chat.purgeSecrets.",
  },
  service_oauth_clients: {
    boundedBy:
      "Operator-managed clients, cascade-deleted with their OAuth client or organization.",
  },
  desktop_presence: {
    boundedBy:
      "One observation per account, organization and installation, overwritten by heartbeats and cascade-deleted with the account or organization.",
  },
  ai_execution_records: {
    ttlColumn: "created_at",
    sweeper: "pruneAIExecutionRecords",
  },
  desktop_runners: {
    boundedBy:
      "At most DESKTOP_RUNNER_LIMITS.maxRunnersPerAccount runners per account and organization, one per installation and device key, overwritten by each socket, evicted when idle at the cap, and cascade-deleted with the account, the organization or the membership.",
  },
  desktop_runner_runs: {
    ttlColumn: "updated_at",
    sweeper: "pruneEndedRuns",
  },
  desktop_runner_commands: {
    boundedBy:
      "At most DESKTOP_RUNNER_LIMITS.maxCommandsPerRun commands per run, cascade-deleted when pruneEndedRuns deletes the ended run.",
  },
  desktop_runner_app_calls: {
    boundedBy:
      "MAX_APP_CALLS_PER_RUN rows per run, a few more only when calls were answered at the same moment, each within the chat app part limit, cascade-deleted when pruneEndedRuns deletes the ended run.",
  },
  desktop_runner_tool_grants: {
    boundedBy:
      "One row per approval request of a run, whose stored messages DESKTOP_RUNNER_LIMITS bounds, cascade-deleted when pruneEndedRuns deletes the ended run.",
  },
  desktop_runner_document_calls: {
    boundedBy:
      "At most MAX_DOCUMENT_CALLS_PER_RUN rows per run, each within the tool's input limits, cascade-deleted when pruneEndedRuns deletes the ended run and with the run's thread.",
  },
  desktop_runner_folder_restores: {
    boundedBy:
      "At most one live undo per run and one more per refused or expired attempt the member asks again, cascade-deleted when pruneEndedRuns deletes the ended run.",
  },
  chat_local_run_step_contents: {
    boundedBy:
      "One row per step of a chat's local runs, each within CHAT_LOCAL_RUN_STEP_MAX_BYTES and all of one run within CHAT_LOCAL_RUN_STEP_CONTENT_RUN_BUDGET; cascade-deleted with the turn or message that shows the step, and with the thread.",
  },
  desktop_runner_events: {
    boundedBy:
      "At most DESKTOP_RUNNER_LIMITS.maxMessagesPerRun messages and maxMessageBytesPerRun bytes per run, cascade-deleted when pruneEndedRuns deletes the ended run.",
  },
  task_assignees: {
    boundedBy:
      "Unique task and user assignments, cascade-deleted with either parent.",
  },
  work_obligation_events: {
    boundedBy:
      "Obligation lifecycle history, cascade-deleted with its matter or obligation.",
  },
  search_projection_repair_queue: {
    boundedBy:
      "One pending repair per projection target, removed by the repair drain after projection success or source deletion.",
  },
  feedback_reports: {
    boundedBy:
      "Rate-limited public intake with fingerprint deduplication and receipt lifecycle.",
  },
  agent_registration: {
    ttlColumn: "expires_at",
    sweeper: "auth.sweepRegistrations",
  },
  registration_daily_budget: {
    ttlColumn: "day",
    sweeper: "auth.sweepRegistrations",
  },
  oauth_client: { ttlColumn: "created_at", sweeper: "auth.sweepRegistrations" },
  oauth_client_resource: {
    boundedBy: "Cascade-deleted with its client or resource.",
  },
  mcp_web_handoff: {
    ttlColumn: "expires_at",
    sweeper: "auth.sweepRegistrations",
  },
  oauth_client_assertion: {
    ttlColumn: "expires_at",
    sweeper: "auth.sweepRegistrations",
  },
  verification: { ttlColumn: "expires_at", sweeper: "auth.sweepRegistrations" },
  agent_assertion_replay: {
    ttlColumn: "expires_at",
    sweeper: "auth.sweepRegistrations",
  },
  agent_delegation: {
    boundedBy: "Authenticated account and organization delegation lifecycle.",
  },
  agent_skills: {
    boundedBy: "Organization-owned skill configuration and deletion.",
  },
  skill_blind_tests: {
    ttlColumn: "expires_at",
    sweeper: "skillBlindTests.sweepExpired",
  },
  skill_builds: {
    boundedBy:
      "One row per build chat or saved skill of a user, removed with the unsaved chat, the skill, the organization or the user.",
  },
  audit_logs: {
    boundedBy: "Organization-owned audit history and organization deletion.",
  },
  system_audit_runs: {
    ttlColumn: "created_at",
    sweeper: "audit.purgeSystemRuns",
  },
  billing_draft_user_settings: {
    boundedBy:
      "One consent and preference row per organization and user, deleted on organization offboarding or with its organization or user.",
  },
  billing_arrangements: {
    boundedBy: "Organization-owned billing configuration and deletion.",
  },
  library_usage_items: {
    boundedBy:
      "One row of counts per organization and library item used, cascade-deleted with the item or the organization.",
  },
  library_usage_events: {
    ttlColumn: "occurred_at",
    sweeper: "library.recountUsage",
  },
  owed_work: {
    boundedBy:
      "One row per piece of work a committed write still owes: deleted when the work is done or its attempts are used up, and with the organization; the tokens of a person who left or was deleted, or of a removed connector, stay for 24 hours at most, and the keeping of a held upload until its object would expire.",
  },
  clipboard_pin_envelopes: {
    boundedBy:
      "One encrypted envelope per organization and user, replaced on explicit sync and deleted on organization offboarding, account deletion or organization deletion.",
  },
  dictation_learned_fixes: {
    boundedBy:
      "One row of at most 30 fixes per organization and user, deleted on organization offboarding, account deletion or with its organization or user.",
  },
  buffer_object_cleanup_intents: {
    boundedBy: "Durable cleanup queue drained by buffer-intent reconciliation.",
  },
  desktop_edit_sessions: {
    boundedBy:
      "Authenticated account-owned editing sessions with expiry and revocation.",
  },
  dictation_vocabulary_terms: {
    boundedBy:
      "At most MAX_ORGANIZATION_DICTATION_TERMS words per organization, deleted with it.",
  },
  document_processing_runs: {
    boundedBy:
      "Organization-owned processing history and organization deletion.",
  },
  document_reference_counters: {
    boundedBy:
      "Organization-owned reference counters and organization deletion.",
  },
  unsaved_document_copies: {
    boundedBy:
      "Text its author has yet to decide about: at most MAX_UNSAVED_COPIES_PER_DOCUMENT per person and document, ended by their choice or by a draft that holds it, and deleted with the document, matter or account unless held. It never expires by itself.",
  },
  document_types: {
    boundedBy: "Organization-owned document configuration and deletion.",
  },
  document_citations: {
    boundedBy:
      "One set of citation occurrences per indexed document, replaced on reindex and cascade-deleted with its source version, document or matter.",
  },
  chat_file_documents: {
    boundedBy:
      "At most one row per chat file and matter; deleting the chat file, the document or the matter cascades it.",
  },
  waiting_extraction_starts: {
    boundedBy:
      "At most `MAX_WAITING_STARTS_PER_MATTER` rows a matter; each leaves when a run takes it over, its requester may no longer start it or its tries are used up, and matter deletion cascades it.",
  },
  document_understanding_records: {
    boundedBy:
      "At most one record per file field of an entity version; cascade-deleted with the version, field, matter and organization.",
  },
  agent_skill_original_cleanup_requests: {
    boundedBy:
      "Durable erasure queue of skill file originals; agentSkills.cleanOriginalObjects deletes each row once its objects are erased.",
  },
  account_deletion_remainders: {
    boundedBy:
      "One row per deleted account and organization with content a legal hold retains; legalHolds.finishAccountDeletions deletes it with the last of that content.",
  },
  matter_deletion_remainders: {
    boundedBy:
      "One row per deleted matter with records a legal hold on another matter retains; legalHolds.finishMatterDeletions deletes it with the last of them, and the organization's deletion cascades it.",
  },
  entity_deletion_cleanup_requests: {
    boundedBy: "Durable deletion queue drained by entity deletion cleanup.",
  },
  entities: {
    boundedBy:
      "Matter-owned documents, folders and tasks, held to the matter's document limit and deleted with their matter or by document deletion.",
  },
  entity_versions: {
    boundedBy: "Matter-owned version history and document deletion.",
  },
  document_counters: {
    boundedBy:
      "One reference counter per matter, cascade-deleted with its matter.",
  },
  fields: { boundedBy: "Matter-owned field configuration and deletion." },
  folio_collab_contributions: {
    boundedBy: "Matter-owned collaboration history and matter deletion.",
  },
  folio_collab_room_records: {
    boundedBy:
      "One collaboration room's record log, cascade-deleted with its room and matter.",
  },
  organization_access_states: {
    boundedBy: "One access state per organization, deleted with its owner.",
  },
  organization_configured_access: {
    boundedBy: "Organization-owned access configuration and deletion.",
  },
  organization_file_objects: {
    boundedBy: "Organization-owned objects reconciled during storage deletion.",
  },
  organization_file_usage: {
    boundedBy: "Organization-owned file accounting and deletion.",
  },
  email_delivery_failures: {
    ttlColumn: "failed_at",
    sweeper: "emailDeliverability.receive",
  },
  kept_transcript_deletions: {
    boundedBy:
      "One provider id per transcript still kept at the provider, deleted once the provider confirms its delete; dictation.deleteKeptTranscripts retries the rest and reports any kept past an hour.",
  },
  hosted_customer_erasures: {
    boundedBy:
      "One reference-only intent per deleted organization, settled by the erasure task.",
  },
  hosted_checkout_claims: {
    boundedBy:
      "At most one claim per organization, taken over in place once expired and deleted with its owner.",
  },
  agent_skill_drafts: {
    boundedBy:
      "At most one row per skill, emptied when its changes are published or discarded and deleted with the skill.",
  },
  agent_skill_draft_files: {
    boundedBy:
      "At most the changed files of one skill, held to the per-skill file cap; deleted when the draft is published or discarded.",
  },
  agent_skill_grants: {
    boundedBy:
      "One tier per organization, skill scope and grantee. Deleting the organization, skill, group or target membership removes its grants.",
  },
  organization_settings: {
    boundedBy: "One row per organization, deleted with it.",
  },
  organization_groups: {
    boundedBy:
      "One row per distinct group name in the organization, deleted with its group or organization.",
  },
  organization_group_members: {
    boundedBy:
      "One row per group and organization member, deleted with either.",
  },
  organization_professional_use_acceptances: {
    boundedBy:
      "One acceptance per organization, written once and deleted with its owner.",
  },
  user_professional_use_acceptances: {
    boundedBy:
      "One acceptance per account, written once and deleted with the account.",
  },
  usage_allocations: {
    boundedBy: "Organization-owned usage accounting and deletion.",
  },
  usage_events: {
    boundedBy:
      "Organization-owned immutable usage accounting, retained across member removal and deleted with the organization.",
  },
  usage_lane_counters: {
    boundedBy:
      "One accounting accumulator per organization, user, lane kind and time bucket; historical buckets remain for accounting and are deleted with the organization or user.",
  },
  usage_entitlements: {
    boundedBy: "Organization-owned usage configuration and deletion.",
  },
  usage_provider_webhook_events: {
    boundedBy:
      "Provider-authenticated event identity and replay-safe processing.",
  },
  usage_seat_assignments: {
    boundedBy: "Organization-owned seat configuration and deletion.",
  },
  agent_skill_law_member_settings: {
    boundedBy:
      "One answer per organization and member, deleted with the membership, the organization or the account.",
  },
  chat_run_on_user_choices: {
    boundedBy:
      "One preference row per organization and user, deleted with either.",
  },
  citation_style_user_choices: {
    boundedBy:
      "Authenticated account-owned formatting preferences and deletion.",
  },
  template_lookup_format_user_defaults: {
    boundedBy:
      "Authenticated account-owned formatting preferences and deletion.",
  },
  pending_uploads: {
    boundedBy:
      "Authenticated organization-owned upload staging, settled or cancelled by its owner.",
  },
  cell_metadata: {
    boundedBy: "Matter-owned cell metadata and document deletion.",
  },
  search_document_preview_passages: {
    boundedBy:
      "Derived document projection replaced or deleted with its source.",
  },
  search_documents: {
    boundedBy:
      "Derived document projection replaced or deleted with its source.",
  },
  contact_search_document_preview_passages: {
    boundedBy:
      "Derived contact projection replaced or deleted with its source.",
  },
  contact_search_documents: {
    boundedBy:
      "Derived contact projection replaced or deleted with its source.",
  },
  workspace_search_document_preview_passages: {
    boundedBy: "Derived matter projection replaced or deleted with its source.",
  },
  workspace_search_documents: {
    boundedBy: "Derived matter projection replaced or deleted with its source.",
  },
  // A public decision read may fetch a deferred document itself, once per
  // decision, and store it through the ingestion path.
  case_law_search_documents: {
    boundedBy:
      "Derived document projection replaced or deleted with its source.",
  },
  case_law_search_document_preview_passages: {
    boundedBy:
      "Derived document projection replaced or deleted with its source.",
  },
  case_law_corpus_upload_intents: {
    boundedBy:
      "At most one active reservation per decision, deleted at settlement or by the upload cleanup task.",
  },
  case_law_corpus_pack_refs: {
    boundedBy: "One row per decision pointer, rewritten with the pointer.",
  },
  corpus_index_projection_states: {
    boundedBy: "One row per corpus entity and index generation.",
  },
  user: { boundedBy: "Account lifecycle and authenticated account deletion." },
  session: {
    boundedBy: "Account lifecycle, session expiry, and session revocation.",
  },
  security_email_log: {
    ttlColumn: "created_at",
    sweeper: "auth.sweepRegistrations",
  },
  session_sign_ins: {
    boundedBy:
      "One row per session, cascade-deleted with the session it describes.",
  },
  account: { boundedBy: "Cascade-deleted with its account owner." },
  two_factor: {
    boundedBy: "Account-owned configuration deleted with its owner.",
  },
  organization: {
    boundedBy:
      "Organization lifecycle and authenticated organization deletion.",
  },
  member: { boundedBy: "Organization and account membership lifecycle." },
  invitation: {
    boundedBy: "Organization-owned invitations removed with the organization.",
  },
  jwks: { boundedBy: "Server-managed signing key rotation." },
  apikey: {
    boundedBy: "Authenticated account-owned key creation and revocation.",
  },
  oauth_resource: { boundedBy: "Server-managed resource configuration." },
  oauth_access_token: {
    boundedBy:
      "Client and account lifecycle; issuance requires authorized credentials.",
  },
  oauth_refresh_token: {
    boundedBy:
      "Client and account lifecycle; issuance requires authorized credentials.",
  },
  oauth_consent: {
    boundedBy: "Authenticated account-owned consent and revocation.",
  },
  oauth_grant_revocations: {
    boundedBy:
      "One row per ended OAuth grant, so at most the grants an account made; an account's rows older than an access token's lifetime are pruned when it next disconnects an app, and rows are cascade-deleted with the account or organization.",
  },
  scim_connection_binding: {
    boundedBy:
      "Organization-owned SCIM directory provisioning state managed by @better-auth/scim.",
  },
  scim_group: {
    boundedBy:
      "Organization-owned SCIM directory provisioning state managed by @better-auth/scim.",
  },
  scim_group_member: {
    boundedBy:
      "Organization-owned SCIM directory provisioning state managed by @better-auth/scim.",
  },
  scim_identity_tombstone: {
    boundedBy:
      "Organization-owned SCIM directory provisioning state managed by @better-auth/scim.",
  },
  scim_managed_connection: {
    boundedBy:
      "Organization-owned SCIM directory provisioning state managed by @better-auth/scim.",
  },
  scim_managed_connection_event: {
    boundedBy:
      "Organization-owned SCIM directory provisioning state managed by @better-auth/scim.",
  },
  scim_managed_credential: {
    boundedBy:
      "Organization-owned SCIM directory provisioning state managed by @better-auth/scim.",
  },
  scim_projection_grant: {
    boundedBy:
      "Organization-owned SCIM directory provisioning state managed by @better-auth/scim.",
  },
  scim_subject: {
    boundedBy:
      "Organization-owned SCIM directory provisioning state managed by @better-auth/scim.",
  },
  scim_user: {
    boundedBy:
      "Organization-owned SCIM directory provisioning state managed by @better-auth/scim.",
  },
  organization_sso_pending_member: {
    boundedBy:
      "Organization and account lifecycle; cascade-deleted with either owner and cleared on account deletion.",
  },
} as const;

export const tableRetention = (table: string): TableRetention | undefined => {
  const declarations: Readonly<Record<string, TableRetention>> =
    TABLE_RETENTION;
  return declarations[table];
};
