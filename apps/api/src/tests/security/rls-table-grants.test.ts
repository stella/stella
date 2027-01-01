import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import nodePath from "node:path";

const DRIZZLE_DIR = nodePath.resolve(import.meta.dir, "../../../drizzle");
const BOOTSTRAP_MIGRATION = "20260510140000_document_rls_role_bootstrap";

// Deployed migrations contain these reviewed dynamic grants. New grants
// must be literal SQL so the privilege parser below can classify their target;
// an exact site allowlist prevents EXECUTE format(...) from becoming a bypass.
const AUDITED_DYNAMIC_GRANT_SITES = new Set([
  "20260510140000_document_rls_role_bootstrap: EXECUTE format( 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %s TO stella', target_table )",
  "20260510140000_document_rls_role_bootstrap: EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %s TO stella', target_sequence)",
  "20260510140000_document_rls_role_bootstrap: EXECUTE format('GRANT stella TO %I', CURRENT_USER)",
  "20260516000000_case_law_ingestion_role: EXECUTE format( 'GRANT USAGE, SELECT ON SEQUENCE %s TO stella_ingestion', target_sequence )",
  "20260516000000_case_law_ingestion_role: EXECUTE format('GRANT stella_ingestion TO %I', CURRENT_USER)",
  "20260808014000_legal_lists: EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I TO stella', table_name)",
  "20261003122400_public_sanctions_reader: EXECUTE format('GRANT stella_public_sanctions_reader TO %I WITH SET TRUE, INHERIT FALSE', CURRENT_USER)",
  "20261003122400_ingestion_role_set_grant: EXECUTE format('GRANT stella_ingestion TO %I WITH SET TRUE', CURRENT_USER)",
]);

// These migrations were already in the tree when the bootstrap migration
// introduced the `stella` RLS role and dynamically granted all existing
// RLS tables. Do not add new migrations here; post-bootstrap tables need
// an explicit table grant so existing deployed databases cannot drift.
const BOOTSTRAP_COVERED_RLS_MIGRATIONS = new Set([
  "20260429152450_entity-version-ai-summaries",
  "20260429205610_global-search-indexes",
  "20260429220500_global-search-unaccent",
  "20260430131000_agenda_scheduler_infosoud",
  "20260430211000_type-jsonb-metadata",
  "20260501090000_entity-name-not-null",
  "20260501115500_jsonb-driver-casts",
  "20260501130000_chat-threads-context-matter-ids",
  "20260501131500_case-law-offset-cursors",
  "20260502093000_user-word-edit-preferences",
  "20260502100000_property-status-cleanup",
  "20260503100000_chat-threads-data-workspace-ids",
  "20260503120000_anonymization_blacklist_entries",
  "20260503150000_personal-matters",
  "20260503184500_docx-folio-justifications-types",
  "20260504000000_prompt-shortcuts",
  "20260504100000_chat-threads-organization-scope",
  "20260506100000_cell-metadata",
  "20260507110000_practice-jurisdictions",
  "20260507130000_mcp_connectors",
  "20260507140000_mcp_connection_enabled",
  "20260508152000_mcp_connection_resource_url",
  "20260508161000_mcp_connection_authorization_server_url",
  "20260509220000_disabled-native-tools",
]);

// Post-bootstrap RLS tables that are read-only for `stella`. Global legal-data
// tables and derived preview passages are maintained by privileged background
// writers, so the request role correctly receives SELECT only, not full DML.
const POST_BOOTSTRAP_SELECT_ONLY_TABLES = new Set([
  "organization_tool_credentials",
  // The worker counts the calls; the settings only read the day.
  "agent_skill_law_call_days",
  // File usage is written through the owner transaction; scoped requests may
  // read only their organization's counter and object records.
  "organization_file_usage",
  "organization_file_objects",
  // What local runs' steps produced: the gateway's owner connection writes a
  // step with its run's budget; a scoped request reads it with its thread.
  "chat_local_run_step_contents",
  // History written only by the record_agent_skill_revision trigger.
  "agent_skill_revisions",
  // A collaboration room's record log: the collaboration service appends
  // through the owner transaction; a scoped request reads a visible room's log.
  "folio_collab_room_records",
  "document_citations",
  // Starts kept behind a running extraction: the run store's owner connection
  // writes them; a scoped request reads those of its matters.
  "waiting_extraction_starts",
  "search_document_preview_passages",
  "contact_search_document_preview_passages",
  "workspace_search_document_preview_passages",
  "chat_thread_search_preview_passages",
  "case_law_search_document_preview_passages",
  "case_law_index_jobs",
  // Append-only ingestion registry: request code reads the bounded country
  // set for census; decision-write triggers are its only writer.
  "case_law_corpus_jurisdictions",
  "legislation_sources",
  "legislation_documents",
  "legislation_search_documents",
  "legislation_index_jobs",
  "legislation_amendment_snapshots",
  "legislation_amendments",
  // Crawl bookkeeping: the app role reads coverage for reporting, only
  // ingestion writes it.
  "case_law_coverage_slices",
  "case_law_completeness_census",
  // Listed decisions the reconciliation could not ingest. Same shape as the
  // coverage ledger it sits beside: read by the ingestion status rollup,
  // written only by the reconciliation loop.
  "case_law_reconciliation_items",
  // Removal retries are corpus coordination state; ingestion owns mutations.
  "case_law_removal_reconciliation_items",
  // Who holds a withdrawn decision's text back: the ingestion health report
  // reads it, only the withdrawal's owner writes it.
  "case_law_withdrawal_holds",
  // Where the citation-resolution walk had got to. Operational progress the
  // status rollup reads; only the resolution loop advances it.
  "case_law_citation_resolution_progress",
  // Where the citation-authority sweep is in its pass; only the sweep writes it.
  "case_law_citation_authority_sweep",
  // Dormant compatibility tables retained until the rolling-deploy and
  // rollback window closes; their existing migration grants SELECT only.
  "case_law_citation_resolution_census_runs",
  "case_law_citation_resolution_census",
  // Provision references extracted from decision text: global legal data read
  // by the public case-law reads, written only by the extraction loop.
  "case_law_provision_citations",
  // Distinct-decision statute citation projections: request code reads the
  // rollups and completion receipt; ingestion triggers own every mutation.
  "case_law_statute_citation_memberships",
  "case_law_statute_citation_counts",
  "case_law_statute_citation_count_state",
  "case_law_decision_citation_stats",
  "case_law_decision_citation_stats_state",
  // Per-decision provision-citation state and revisions: request code reads
  // them; owner-run database functions and the extraction writers own every
  // mutation.
  "case_law_provision_scope_transitions",
  "case_law_provision_extraction_revisions_registry",
  "case_law_provision_extraction_revisions",
  "case_law_provision_extractions",
  // Publisher-stated decision identifiers: global legal data read by public
  // case-law projections, written only by ingestion and the bounded backfill.
  "case_law_decision_identifiers",
  // A court's judges and the judges each decision names: global legal data
  // read by the public decision read, written only by the roster import and
  // the ingestion pipeline.
  "case_law_judges",
  "case_law_decision_judges",
  // Where a replaced decision's anchors went: written by the decision write,
  // read by the public anchor redirect read.
  "case_law_decision_anchor_redirects",
  // Appeal links between decisions: global legal data read by public
  // case-law reads, written only by the ingestion pipeline.
  "case_law_decision_reviews",
  // A directory court's rank: global legal data read by case-law search and
  // citation scoring, written only by its seed migrations and the seed script.
  "case_law_court_directory_ranks",
  // Addresses erased out of shared corpus packs: every corpus read consults
  // them before it fetches, and only the erasure path writes them.
  "case_law_corpus_tombstones",
  // Durable operator progress: request code may inspect the rollout receipt;
  // only the ingestion role and the maintenance script may advance it.
  "case_law_decision_identifier_backfills",
  // Corpus-index generation identity is immutable control-plane state. The
  // request role resolves serving generations but never mutates the registry.
  "corpus_index_generations",
  // A group's contract binding and readiness: ingestion binds and attests,
  // request code only asks whether a group may be read.
  "corpus_index_group_enrollments",
  // Per-jurisdiction serving pointers: request code resolves which generation
  // serves a jurisdiction; only the gated flip and promotion write them.
  "corpus_index_jurisdiction_serving",
  // Route modes: request code may read what a generation is told; only the
  // operator command sets a mode.
  "corpus_index_generation_route_modes",
  // Withdrawal history is read by requests and appended only by ingestion.
  "corpus_index_group_withdrawals",
  // Seeding facts: request code may read whether a route is seeded; only the
  // seeding walk and the generation's lifecycle write them.
  "corpus_index_generation_seeding_passes",
  "corpus_index_route_seedings",
  "corpus_index_route_date_walks",
  // Flip receipts: request code may read them; only the guarded flip
  // appends one.
  "corpus_index_generation_flips",
  // Mutation revisions are appended and pruned only by ingestion triggers;
  // request code may read the current proof watermark.
  "corpus_index_projection_revisions",
  // Final-generation desired/applied state and append intents are durable
  // control-plane records. Request handlers may observe them; ingestion alone
  // mutates the state machine.
  "corpus_index_projection_states",
  "corpus_index_projection_intents",
  // Route readiness proofs: request code may read whether a route is proven;
  // only the projection runner advances or revokes one.
  "corpus_index_route_proofs",
  // Global reference editions are read by request code and written by ingestion.
  "sanctions_edition_fanouts",
  "sanctions_sources",
  "sanctions_editions",
  "sanctions_entry_payloads",
  "sanctions_edition_entries",
  // Official interest-rate histories: calculations read them; only the
  // scheduled refresh adds a change.
  "reference_rate_series",
  "reference_rate_changes",
]);

// Request transactions append history and read it on later requests.
// The role needs SELECT and INSERT, never UPDATE or DELETE.
const POST_BOOTSTRAP_APPEND_ONLY_TABLES = new Set([
  "account_audit_logs",
  "chat_kept_queued_messages",
  "chat_placeholder_origins",
  "chat_thread_names",
  "chat_thread_placeholders",
  "chat_message_revisions",
  "chat_message_rewrites",
  "document_review_finding_decisions",
  "legal_graph_edges",
  "legal_list_item_source_decisions",
]);

// Audit trails the request role may only append to: INSERT, nothing else.
// The table owner reads them and purges rows past retention.
const POST_BOOTSTRAP_INSERT_ONLY_TABLES = new Set([
  "system_audit_runs",
  // Library uses: the request role records its own, never reads or changes
  // one; counts come from the projection and the owner purges expired rows.
  "library_usage_events",
  // The request role records the work its write owes; the owner does it.
  "owed_work",
]);

// Invoker-maintained projections may track state changes; deletion is owned
// by the source row's cascading foreign key, never the request role.
const POST_BOOTSTRAP_MUTABLE_PROJECTION_TABLES = new Set([
  // Publishing or discarding empties a draft; the row leaves with its skill.
  "agent_skill_drafts",
  "time_entry_timer_states",
  "time_daily_targets",
  // Action state transitions use UPDATE; owner cleanup and thread cascades delete.
  "outbound_actions",
  // Account export ledger: request transactions create and transition rows;
  // only the table owner deletes them, during account erasure.
  "account_exports",
  // Legal holds: request transactions place and release holds; a hold row is
  // removed only by the delete backstop after release, never by the request
  // role.
  "legal_holds",
]);
const REPLACE_ONLY_TABLES = new Set([
  // A save replaces the revision's complete set of citations.
  "agent_skill_citations",
  // What a waiting call will send is written once; settling it replaces the row.
  "chat_waiting_call_inputs",
  // Named letterheads are immutable. Replacements receive a new identity.
  "organization_letterheads",
]);
const REPLACE_ONLY_PRIVILEGES = new Set(["select", "insert", "delete"]);
const MUTABLE_PROJECTION_PRIVILEGES = new Set(["select", "insert", "update"]);

// Tables whose request-role updates are limited to named columns, beside the
// table-wide privileges listed with them.
const POST_BOOTSTRAP_COLUMN_MUTABLE_TABLES = new Map([
  [
    // The link identity and access stamp are outside request writers' authority.
    "invoice_sends",
    {
      privileges: new Set(["select", "insert"]),
      update: new Set([
        "delivery_status",
        "failed_recipients",
        "revoked_at",
        "revoked_by_user_id",
      ]),
    },
  ],
  [
    // A grant changes its tier; one for somebody else is another grant.
    "agent_skill_grants",
    {
      privileges: new Set(["select", "insert", "delete"]),
      update: new Set(["tier"]),
    },
  ],
]);

// Tables whose request-role writes are limited to named columns on both
// INSERT and UPDATE. The counter row of a library item: the request role
// creates it on a first use and may only mark it due for a recount; the
// counts themselves are written by the scheduler's owner role.
const POST_BOOTSTRAP_COLUMN_SCOPED_WRITE_TABLES = new Map([
  [
    "library_usage_items",
    {
      insert: new Set([
        "organization_id",
        "item_kind",
        "item_id",
        "skill_id",
        "template_id",
        "playbook_id",
        "style_set_id",
        "refresh_due_at",
      ]),
      update: new Set(["refresh_due_at"]),
    },
  ],
]);

// Internal handoff tables whose scoped role needs INSERT but not table-wide
// SELECT. Privileged workers own reads; a table may additionally grant a
// narrowly scoped transition such as deleting an exact cleanup tombstone.
const POST_BOOTSTRAP_SCOPED_HANDOFF_TABLES = new Set([
  "buffer_object_cleanup_intents",
  "entity_deletion_cleanup_requests",
  "template_deletion_cleanup_requests",
]);

// The authenticated census reads only continuation progress.
const POST_BOOTSTRAP_COLUMN_SELECT_TABLES = new Map([
  [
    "case_law_reconciliation_walks",
    new Set([
      "source_id",
      "slice",
      "phase",
      "pages_done",
      "total_pages",
      "expires_at",
    ]),
  ],
]);

// Post-bootstrap control-plane tables that deny `stella` entirely
// (deny-all RLS policy + REVOKE ALL, like `oauth_client`). They
// deliberately grant stella nothing, so the grant requirement does not
// apply. Their migration must REVOKE ALL from stella instead.
const POST_BOOTSTRAP_DENY_STELLA_TABLES = new Set([
  // Whom stored comments name: the owed work alone writes and reads it, and a
  // request only leaves the names with the draft.
  "document_comment_mentions",
  "agent_skill_law_jobs",
  "organization_creation_requests",
  // Sign-in locations and review state: auth data read and written only by
  // the owner connection, scoped to the authenticated user in each query.
  "session_sign_ins",
  // Metadata-only security email dispatch log: auth data read and written only
  // by the owner connection, scoped to the authenticated user in each query.
  "security_email_log",
  // Work-identifier aliases are served through the public-law reader; the
  // request role has no direct access to this ingestion-owned relation.
  "legislation_work_identifiers",
  // Corrections are written by ingestion and read through the same reader.
  "legislation_corrigenda",
  "legislation_correction_places",
  "synthetic_session_control",
  // Guidance is ingestion-owned; reads go through the public-law reader only.
  "soft_law_sources",
  "soft_law_ingestion_attempts",
  "soft_law_documents",
  "soft_law_document_versions",
  "soft_law_document_locators",
  // Maintenance checkpoints belong to the database owner, never request roles.
  "database_backfill_states",
  "case_law_sitemap_changes",
  "case_law_sitemap_drain_progress",
  // Ranking-signal changes: owner-run triggers enqueue, the ingestion role's
  // projection drain consumes; request code never reads them.
  "case_law_ranking_signal_changes",
  // Citation arrivals: decision writes enqueue them and the citation graph's
  // drain consumes them, both on the ingestion role; request code never
  // reads them.
  "case_law_citation_arrivals",
  // Bulk load ledger: the ingestion role's loader writes and reads its
  // progress and exceptions; request code never reads them.
  "case_law_bulk_load_shards",
  "case_law_bulk_load_exceptions",
  // Hosts whose reopened citations the drain still decides: written by the
  // ingestion role; readers ask the owner's definer whether one host is
  // queued, and request code never reads it.
  "case_law_citation_host_reopens",
  // Moved citation keys the drain still works through: decision writes queue
  // them and the drain deletes them, both on the ingestion role; request code
  // never reads it.
  "case_law_citation_key_reopens",
  // Removed decision ids: the removal writes them on the ingestion role and
  // the withdrawal status view reads them as owner; request code never does.
  "case_law_removed_decisions",
  // Former addresses of stored text: owner-run triggers record them and the
  // ingestion role's erasures take them; request code never reads them.
  "case_law_dropped_copies",
  "case_law_saved_states",
  // Fixed-list re-read runs and items: internal ingestion state; request code
  // never reads them.
  "case_law_reread_runs",
  "case_law_reread_items",
  // The settlement queue: owner-run triggers enqueue delete tasks, the
  // ingestion role's settlement leases and drops them; request code never
  // reads them.
  "corpus_index_projection_delete_tasks",
  // The change log: an owner-run trigger appends, the ingestion role's
  // routes read and prune it; request code never reads the log or the
  // routes' proved positions.
  "corpus_change_log",
  "corpus_generation_routes",
  "case_law_sitemap_refresh_cursor",
  "case_law_sitemap_shard_counts",
  "case_law_sitemap_touches",
  // Coverage populations: owner-maintained, read only by the public-law reader.
  "case_law_population_counts",
  "case_law_population_deltas",
  "case_law_population_projections",
  "case_law_population_seed_state",
  "case_law_calendar_counts",
  "case_law_calendar_deltas",
  "case_law_calendar_projections",
  "case_law_calendar_seed_state",
  "case_law_decision_massime",
  // Removal generations are owner/ingestion-only, beside shard staging counts.
  "case_law_isir_struck_off_proceedings",
  "case_law_isir_attachment_raw",
  "case_law_isir_attachment_raw_scans",
  "case_law_sitemap_country_generations",
  "case_law_visibility_revision",
  "case_law_replay_batches",
  "case_law_replay_blocked",
  "case_law_replay_daily_rows",
  // Retained-input retry charges belong to the replay owner.
  "case_law_replay_evidence_daily_rows",
  "case_law_replay_source_progress",
  "case_law_replay_audit_events",
  "eu_completion_receipts",
  "eu_completion_request_hours",
  "eu_completion_approvals",
  "eu_completion_controls",
  "action_cost_records",
  "action_cost_calls",
  // Provider erasure intents belong to the scheduler, never request roles.
  "hosted_customer_erasures",
  // Skill original erasure queue: an owner-run trigger records keys and the
  // scheduler erases them; request roles never see it.
  "agent_skill_original_cleanup_requests",
  // Kept provider transcript ids: the dictation door records them on the
  // owner connection and the scheduler deletes them; request roles never.
  "kept_transcript_deletions",
  // Delivery failures per address: the provider event consumer and the
  // sign-in door use the owner connection; request roles never.
  "email_delivery_failures",
  // Chat content repair receipts: forced owner-only RLS; the owner-run
  // backfill and deploy repair write them, request roles never see them.
  "chat_content_v3_backfill_receipts",
  // Search backfill retries are ingestion control state, not request data.
  "case_law_search_backfill_failures",
  // Professional-use acceptances are written once at account or
  // organization creation on the owner connection.
  "user_professional_use_acceptances",
  "organization_professional_use_acceptances",
  // A reader's failed analysis run: written and read only by the owner
  // connection that runs the analysis.
  "case_law_analysis_failures",
  "registration_daily_budget",
  "agent_registration",
  "agent_trusted_issuer",
  "agent_delegation",
  "agent_assertion_replay",
  "desktop_device_proof_replays",
  // Desktop runner sockets, runs, commands and events: the gateway serves
  // sockets and sweeps leases across organizations on the owner connection.
  "desktop_runners",
  "desktop_runner_runs",
  "desktop_runner_commands",
  "desktop_runner_events",
  "desktop_runner_app_calls",
  "desktop_runner_tool_grants",
  "desktop_runner_document_calls",
  "desktop_runner_folder_restores",
  // Better Auth OAuth control-plane state. Request-role access would expose
  // resource policy or let tenant traffic change token authorization rules.
  "oauth_resource",
  "oauth_client_resource",
  "oauth_client_assertion",
  "oauth_grant_revocations",
  "mcp_web_handoff",
  "service_oauth_clients",
  // Organization SSO providers (sealed client secrets) and policies: read
  // only by the auth layer on the owner connection.
  "sso_provider",
  "organization_sso_policy",
  "organization_sso_domain",
  "organization_sso_pending_member",
  "organization_two_factor_policy",
  "organization_trusted_issuer",
  "organization_ai_client_policy",
  "scim_connection_binding",
  "scim_group",
  "scim_group_member",
  "scim_identity_tombstone",
  "scim_managed_connection",
  "scim_managed_connection_event",
  "scim_managed_credential",
  "scim_projection_grant",
  "scim_subject",
  "scim_user",
  // Machine API keys: credential digests plus the permission set each key
  // carries. A tenant-scoped connection must be able to neither read a digest
  // nor widen a key's permissions, so every access goes through better-auth on
  // the owner connection.
  "apikey",
  "case_law_corpus_upload_intents",
  // Which decision owns which member of a corpus pack: ingestion bookkeeping
  // beside the upload intents, never read through the request role.
  "case_law_corpus_pack_refs",
  // Object-store addresses being removed: ingestion bookkeeping beside the
  // upload intents, never read through the request role.
  "corpus_address_holds",
  // When their age was last reported, beside them.
  "corpus_address_hold_reports",
  // Raw prefixes owed a sweep: keys of erased decisions, recorded by
  // ingestion and erasure and drained by the root scheduler.
  "case_law_raw_sweeps",
  // Names stored legislation titles state: written by ingestion and the owner
  // backfill, read by the public-law reader, never by the request role.
  "legislation_work_names",
  // Internal ingestion coordination: publisher aliases are reserved before
  // decision writes and must never be queried through the request role.
  "case_law_decision_source_identities",
  // Court-qualified fallback identity keys are reserved with the decision row
  // write by ingestion; request transactions never read them.
  "case_law_decision_fallback_identities",
  // UUID retirement is ingestion-owned; request transactions cannot access it.
  "case_law_decision_aliases",
  // Retired publisher identities are ingestion repair state; request
  // transactions must not observe or mutate them.
  "case_law_decision_alias_moved_identities",
  // The same: reasons and other supplements waiting for, or composed into,
  // their judgment; only the ingestion role reads or writes them.
  "case_law_decision_supplements",
  // A source's record held as an attachment to another source's decision:
  // ingestion state only, never read through the request role.
  "case_law_held_decision_attachments",
  // Retained inputs and their retry accounting are ingestion-only.
  "case_law_ingestion_failure_evidence",
  "case_law_failure_evidence_retry_records",
  // Only ingestion may read or mutate the saved listing pages and charges.
  "case_law_reconciliation_walk_pages",
  "case_law_whole_source_rollover_charges",
  // Reviewed citation labels: read by ingestion, written by the operator
  // script on the owner connection, never read through the request role.
  "case_law_citation_reviews",
  "case_law_citation_doctrine_reviews",
  // Legislation work-change queue: written only by triggers on
  // legislation_documents, as the legislation writer.
  "legislation_work_changes",
  "account_deletion_effect_chunks",
  "entity_deletion_effect_chunks",
  // Deleted matters a scheduler still finishes: the owner connection writes
  // and reads it, never the request role.
  "matter_deletion_remainders",
  // The same for deleted accounts.
  "account_deletion_remainders",
  // Provision extraction scopes: admission is read only through the owner-run
  // case_law_provision_extraction_in_scope, so no role reads the table.
  "case_law_provision_extraction_scopes",
  // Backfill progress: owned by the provision state backfill job, no request read.
  "case_law_provision_repair_cursors",
  "case_law_provision_admission",
  // Public sitemap shard snapshot: written by the owner-run scheduler refresh
  // and read only by the public-law reader, never through the request role.
  "case_law_sitemap_shards",
  // The files the owner-run renderer writes from those shards: read only by
  // the public-law reader, and deleted by the ingestion role on a removal.
  "case_law_sitemap_shard_files",
  "case_law_browse_facet_counts",
  "case_law_source_arrivals",
  "case_law_coverage_summaries",
  "legislation_facet_counts",
  "legislation_facet_refreshes",
  "statute_sitemap_shards",
  // Filed feedback reports: no tenant read surface, and the request role must
  // be able neither to read one nor to file one under another reporter's
  // identity. Written only through the owner connection in
  // lib/db/feedback-report-store.ts.
  "feedback_reports",
]);

const SQL_IDENTIFIER_PATTERN =
  /"(?<quoted>[^"]+)"|(?<unquoted>[a-z_][a-z0-9_]*)/giu;
const DYNAMIC_GRANT_PATTERN = /\bEXECUTE\b[^;]*\bGRANT\b[^;]*/giu;

type RlsTableIntroduction = {
  migration: string;
  table: string;
};

const identifierNamesFromSql = (sqlList: string): string[] =>
  [...sqlList.matchAll(SQL_IDENTIFIER_PATTERN)].map((match) => {
    if (match.groups?.["quoted"] !== undefined) {
      return match.groups["quoted"];
    }

    return match.groups?.["unquoted"]?.toLowerCase() ?? "";
  });

const tableNameFromSql = (sqlTarget: string): string | null =>
  identifierNamesFromSql(sqlTarget)
    .toReversed()
    .find((name) => name !== "public") ?? null;

const stripSqlLineComments = (contents: string): string =>
  contents
    .split(/\r?\n/u)
    .map((line) => {
      const commentStart = line.indexOf("--");
      return commentStart === -1 ? line : line.slice(0, commentStart);
    })
    .join("\n");

const sqlStatements = (contents: string): string[] =>
  stripSqlLineComments(contents)
    .split(";")
    .map((statement) => statement.replace(/\s+/gu, " ").trim())
    .filter((statement) => statement.length > 0);

type DynamicGrantSitesOptions = {
  contents: string;
  migration: string;
};

const dynamicGrantSites = ({
  contents,
  migration,
}: DynamicGrantSitesOptions): string[] => {
  const uncommented = stripSqlLineComments(contents);
  return [...uncommented.matchAll(DYNAMIC_GRANT_PATTERN)].map(
    (match) => `${migration}: ${match[0].replace(/\s+/gu, " ").trim()}`,
  );
};

type GrantsRequiredPrivilegesOptions = {
  table: string;
  privileges: Set<string>;
  grantsTableDml: boolean;
  columnUpdates?: Set<string>;
  columnInserts?: Set<string>;
  columnSelects?: Set<string>;
};

const TABLE_MUTATION_PRIVILEGES = new Set([
  "all",
  "delete",
  "insert",
  "maintain",
  "references",
  "trigger",
  "truncate",
  "update",
]);
const APPEND_ONLY_FORBIDDEN_PRIVILEGES = new Set([
  "all",
  "delete",
  "maintain",
  "references",
  "trigger",
  "truncate",
  "update",
]);
const STELLA_GRANT_GRANTEES = new Set(["public", "stella"]);

const grantsRequiredPrivileges = ({
  table,
  privileges,
  grantsTableDml,
  columnUpdates,
  columnInserts,
  columnSelects,
}: GrantsRequiredPrivilegesOptions): boolean => {
  const scopedSelect = POST_BOOTSTRAP_COLUMN_SELECT_TABLES.get(table);
  if (scopedSelect !== undefined) {
    return (
      privileges.size === 0 &&
      columnInserts === undefined &&
      columnUpdates === undefined &&
      columnSelects !== undefined &&
      columnSelects.isSupersetOf(scopedSelect) &&
      columnSelects.isSubsetOf(scopedSelect)
    );
  }
  if (columnSelects !== undefined) {
    return false;
  }
  const scopedWrites = POST_BOOTSTRAP_COLUMN_SCOPED_WRITE_TABLES.get(table);
  if (scopedWrites !== undefined) {
    return (
      privileges.size === 1 &&
      privileges.has("select") &&
      columnInserts !== undefined &&
      columnInserts.isSupersetOf(scopedWrites.insert) &&
      columnInserts.isSubsetOf(scopedWrites.insert) &&
      columnUpdates !== undefined &&
      columnUpdates.isSupersetOf(scopedWrites.update) &&
      columnUpdates.isSubsetOf(scopedWrites.update)
    );
  }
  const mutable = POST_BOOTSTRAP_COLUMN_MUTABLE_TABLES.get(table);
  if (mutable !== undefined) {
    return (
      privileges.isSupersetOf(mutable.privileges) &&
      privileges.isSubsetOf(mutable.privileges) &&
      columnInserts === undefined &&
      columnUpdates !== undefined &&
      columnUpdates.isSupersetOf(mutable.update) &&
      columnUpdates.isSubsetOf(mutable.update)
    );
  }
  // Column-scoped INSERT and UPDATE are stripped from `privileges` by the
  // parser, so a table outside the two column-scoped classes above would
  // otherwise pass on its table-level privileges alone.
  if (columnInserts !== undefined || columnUpdates !== undefined) {
    return false;
  }
  if (POST_BOOTSTRAP_SELECT_ONLY_TABLES.has(table)) {
    return (
      privileges.has("select") &&
      privileges.isDisjointFrom(TABLE_MUTATION_PRIVILEGES)
    );
  }
  if (POST_BOOTSTRAP_APPEND_ONLY_TABLES.has(table)) {
    return (
      privileges.has("select") &&
      privileges.has("insert") &&
      privileges.isDisjointFrom(APPEND_ONLY_FORBIDDEN_PRIVILEGES)
    );
  }
  if (POST_BOOTSTRAP_INSERT_ONLY_TABLES.has(table)) {
    return privileges.size === 1 && privileges.has("insert");
  }
  if (REPLACE_ONLY_TABLES.has(table)) {
    return (
      privileges.isSupersetOf(REPLACE_ONLY_PRIVILEGES) &&
      privileges.isSubsetOf(REPLACE_ONLY_PRIVILEGES)
    );
  }
  if (POST_BOOTSTRAP_MUTABLE_PROJECTION_TABLES.has(table)) {
    return (
      privileges.isSupersetOf(MUTABLE_PROJECTION_PRIVILEGES) &&
      privileges.isSubsetOf(MUTABLE_PROJECTION_PRIVILEGES)
    );
  }
  if (POST_BOOTSTRAP_SCOPED_HANDOFF_TABLES.has(table)) {
    return privileges.has("insert");
  }
  return grantsTableDml;
};

const migrationSqlFiles = () =>
  readdirSync(DRIZZLE_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => nodePath.resolve(DRIZZLE_DIR, entry.name, "migration.sql"))
    .filter((path) => existsSync(path))
    .toSorted();

const DROP_TABLE_PREFIX = "DROP TABLE ";
const IF_EXISTS_PREFIX = "IF EXISTS ";
const DROP_TABLE_OPTIONS = new Set(["cascade", "restrict"]);

/**
 * Tables a migration removes. Migrations are history and keep the statements
 * that created and granted a table long after it is gone, so the classification
 * sets below would otherwise have to carry its name forever.
 */
const droppedTableNames = (statement: string): string[] => {
  if (!startsWithSqlKeyword(statement, DROP_TABLE_PREFIX, 0)) {
    return [];
  }
  const target = statement.slice(DROP_TABLE_PREFIX.length);
  const tablesSql = startsWithSqlKeyword(target, IF_EXISTS_PREFIX, 0)
    ? target.slice(IF_EXISTS_PREFIX.length)
    : target;
  return identifierNamesFromSql(tablesSql).filter(
    (name) => name !== "public" && !DROP_TABLE_OPTIONS.has(name),
  );
};

const enableRlsTableName = (statement: string): string | null => {
  const prefix = "ALTER TABLE ";
  const suffix = " ENABLE ROW LEVEL SECURITY";
  const upperStatement = statement.toUpperCase();

  if (!upperStatement.startsWith(prefix) || !upperStatement.endsWith(suffix)) {
    return null;
  }

  return tableNameFromSql(statement.slice(prefix.length, -suffix.length));
};

type StellaTableGrant =
  | {
      type: "tables";
      privileges: Set<string>;
      tables: string[];
      columnUpdates?: Set<string>;
      columnInserts?: Set<string>;
      columnSelects?: Set<string>;
    }
  | {
      type: "all_tables_in_schema";
      privileges: Set<string>;
      schemas: string[];
    };

type SqlKeywordIndexOptions = {
  from?: number;
  keyword: string;
  sql: string;
};

const ASCII_LOWERCASE_A = 97;
const ASCII_LOWERCASE_Z = 122;
const ASCII_CASE_OFFSET = 32;

const asciiUpperCode = (code: number): number =>
  code >= ASCII_LOWERCASE_A && code <= ASCII_LOWERCASE_Z
    ? code - ASCII_CASE_OFFSET
    : code;

const startsWithSqlKeyword = (
  sql: string,
  keyword: string,
  index: number,
): boolean => {
  for (let offset = 0; offset < keyword.length; offset += 1) {
    const sqlCode = sql.codePointAt(index + offset);
    if (
      sqlCode === undefined ||
      asciiUpperCode(sqlCode) !== keyword.codePointAt(offset)
    ) {
      return false;
    }
  }
  return true;
};

/** Locate structural SQL outside double-quoted identifiers. */
const sqlKeywordIndex = ({
  from = 0,
  keyword,
  sql,
}: SqlKeywordIndexOptions): number => {
  let quoted = false;

  for (let index = 0; index <= sql.length - keyword.length; index += 1) {
    if (sql.at(index) === '"') {
      if (quoted && sql.at(index + 1) === '"') {
        index += 1;
        continue;
      }
      quoted = !quoted;
      continue;
    }
    if (!quoted && index >= from && startsWithSqlKeyword(sql, keyword, index)) {
      return index;
    }
  }
  return -1;
};

const grantTargetsStella = (targetClause: string): boolean => {
  const optionsStart = [" WITH GRANT OPTION", " GRANTED BY "]
    .map((keyword) => sqlKeywordIndex({ keyword, sql: targetClause }))
    .filter((index) => index !== -1)
    .toSorted((left, right) => left - right)
    .at(0);
  const granteesSql =
    optionsStart === undefined
      ? targetClause
      : targetClause.slice(0, optionsStart);
  return identifierNamesFromSql(granteesSql).some((grantee) =>
    STELLA_GRANT_GRANTEES.has(grantee.toLowerCase()),
  );
};

const stellaTableGrant = (statement: string): StellaTableGrant | null => {
  const prefix = "GRANT ";
  const onMarker = " ON ";
  const tableMarker = "TABLE ";
  const toMarker = " TO ";
  const upperStatement = statement.toUpperCase();

  if (!upperStatement.startsWith(prefix)) {
    return null;
  }

  const onIndex = sqlKeywordIndex({
    keyword: onMarker,
    sql: statement,
  });
  if (onIndex === -1) {
    return null;
  }
  const targetStart = onIndex + onMarker.length;
  const tablesStart = startsWithSqlKeyword(statement, tableMarker, targetStart)
    ? targetStart + tableMarker.length
    : targetStart;
  const toIndex = sqlKeywordIndex({
    from: tablesStart,
    keyword: toMarker,
    sql: statement,
  });
  if (toIndex <= onIndex) {
    return null;
  }

  const privilegesSql = statement.slice(prefix.length, onIndex);
  const tablesSql = statement.slice(tablesStart, toIndex);
  const targetRoleSql = statement.slice(toIndex + toMarker.length);

  if (!grantTargetsStella(targetRoleSql)) {
    return null;
  }

  const columnUpdates = new Set<string>();
  const columnInserts = new Set<string>();
  const columnSelects = new Set<string>();
  const tablePrivilegesSql = privilegesSql
    .replace(/\bSELECT\s*\(([^)]*)\)/giu, (_match, columns: string) => {
      for (const column of identifierNamesFromSql(columns)) {
        columnSelects.add(column);
      }
      return "";
    })
    .replace(/\bUPDATE\s*\(([^)]*)\)/giu, (_match, columns: string) => {
      for (const column of identifierNamesFromSql(columns)) {
        columnUpdates.add(column);
      }
      return "";
    })
    .replace(/\bINSERT\s*\(([^)]*)\)/giu, (_match, columns: string) => {
      for (const column of identifierNamesFromSql(columns)) {
        columnInserts.add(column);
      }
      return "";
    });
  const privileges = new Set(identifierNamesFromSql(tablePrivilegesSql));
  const allTablesPrefix = "ALL TABLES IN SCHEMA ";
  if (startsWithSqlKeyword(tablesSql, allTablesPrefix, 0)) {
    return {
      type: "all_tables_in_schema",
      privileges,
      schemas: identifierNamesFromSql(tablesSql.slice(allTablesPrefix.length)),
    };
  }
  const tables = identifierNamesFromSql(tablesSql).filter(
    (name) => name !== "public",
  );

  return {
    type: "tables",
    privileges,
    tables,
    ...(columnUpdates.size === 0 ? {} : { columnUpdates }),
    ...(columnInserts.size === 0 ? {} : { columnInserts }),
    ...(columnSelects.size === 0 ? {} : { columnSelects }),
  };
};

const explicitStellaGrantTables = (statement: string): string[] => {
  const grant = stellaTableGrant(statement);
  if (grant?.type !== "tables") {
    return [];
  }
  const grantsTableDml =
    grant.privileges.has("select") &&
    grant.privileges.has("insert") &&
    grant.privileges.has("update") &&
    grant.privileges.has("delete");

  // Normal post-bootstrap tables grant full DML; explicit internal categories
  // enforce their narrower request-role surface.
  return grant.tables.filter((table) =>
    grantsRequiredPrivileges({
      table,
      privileges: grant.privileges,
      grantsTableDml,
      ...(grant.columnUpdates === undefined
        ? {}
        : { columnUpdates: grant.columnUpdates }),
      ...(grant.columnInserts === undefined
        ? {}
        : { columnInserts: grant.columnInserts }),
      ...(grant.columnSelects === undefined
        ? {}
        : { columnSelects: grant.columnSelects }),
    }),
  );
};

const mutationPrivileges = (grant: StellaTableGrant) =>
  grant.type === "tables"
    ? new Set([
        ...grant.privileges,
        ...(grant.columnUpdates === undefined ? [] : ["update"]),
        ...(grant.columnInserts === undefined ? [] : ["insert"]),
      ])
    : grant.privileges;

const columnMutableExcessGrantTargets = (grant: StellaTableGrant): string[] => {
  if (grant.type === "all_tables_in_schema") {
    return grant.schemas.includes("public") &&
      [...POST_BOOTSTRAP_COLUMN_MUTABLE_TABLES.values()].some(
        ({ privileges }) => !grant.privileges.isSubsetOf(privileges),
      )
      ? ["all tables in schema public"]
      : [];
  }
  return grant.tables.filter((table) => {
    const allowed = POST_BOOTSTRAP_COLUMN_MUTABLE_TABLES.get(table);
    return (
      allowed !== undefined &&
      (!grant.privileges.isSubsetOf(allowed.privileges) ||
        (grant.columnUpdates !== undefined &&
          !grant.columnUpdates.isSubsetOf(allowed.update)))
    );
  });
};

/** Table-level privileges a column-scoped write table may carry; its writes
 *  are granted per column only. */
const COLUMN_SCOPED_WRITE_TABLE_PRIVILEGES = new Set(["select"]);

/**
 * Grants that widen a column-scoped write table past its declared columns:
 * table-wide writes, or column writes outside the declared sets. Checked per
 * statement, so a later grant cannot add a column the approved one leaves out.
 */
const columnScopedWriteExcessGrantTargets = (
  grant: StellaTableGrant,
): string[] => {
  if (grant.type === "all_tables_in_schema") {
    return grant.schemas.includes("public") &&
      !grant.privileges.isSubsetOf(COLUMN_SCOPED_WRITE_TABLE_PRIVILEGES)
      ? ["all tables in schema public"]
      : [];
  }
  return grant.tables.filter((table) => {
    const allowed = POST_BOOTSTRAP_COLUMN_SCOPED_WRITE_TABLES.get(table);
    return (
      allowed !== undefined &&
      (!grant.privileges.isSubsetOf(COLUMN_SCOPED_WRITE_TABLE_PRIVILEGES) ||
        (grant.columnInserts !== undefined &&
          !grant.columnInserts.isSubsetOf(allowed.insert)) ||
        (grant.columnUpdates !== undefined &&
          !grant.columnUpdates.isSubsetOf(allowed.update)))
    );
  });
};

const selectOnlyMutationTargets = (grant: StellaTableGrant): string[] => {
  if (mutationPrivileges(grant).isDisjointFrom(TABLE_MUTATION_PRIVILEGES)) {
    return [];
  }
  if (grant.type === "all_tables_in_schema") {
    if (!grant.schemas.includes("public")) {
      return [];
    }
    return ["all tables in schema public"];
  }
  return grant.tables.filter((table) =>
    POST_BOOTSTRAP_SELECT_ONLY_TABLES.has(table),
  );
};

const columnSelectExcessGrantTargets = (grant: StellaTableGrant): string[] => {
  if (grant.type === "all_tables_in_schema") {
    return grant.schemas.includes("public")
      ? ["all tables in schema public"]
      : [];
  }
  return grant.tables.filter((table) => {
    const allowed = POST_BOOTSTRAP_COLUMN_SELECT_TABLES.get(table);
    return (
      allowed !== undefined &&
      (grant.privileges.size !== 0 ||
        grant.columnInserts !== undefined ||
        grant.columnUpdates !== undefined ||
        (grant.columnSelects !== undefined &&
          !grant.columnSelects.isSubsetOf(allowed)))
    );
  });
};

const appendOnlyMutationTargets = (grant: StellaTableGrant): string[] => {
  if (
    mutationPrivileges(grant).isDisjointFrom(APPEND_ONLY_FORBIDDEN_PRIVILEGES)
  ) {
    return [];
  }
  if (grant.type === "all_tables_in_schema") {
    return grant.schemas.includes("public")
      ? ["all tables in schema public"]
      : [];
  }
  return grant.tables.filter((table) =>
    POST_BOOTSTRAP_APPEND_ONLY_TABLES.has(table),
  );
};

const mutableProjectionExcessGrantTargets = (
  grant: StellaTableGrant,
): string[] => {
  if (grant.privileges.isSubsetOf(MUTABLE_PROJECTION_PRIVILEGES)) {
    return [];
  }
  if (grant.type === "all_tables_in_schema") {
    return grant.schemas.includes("public")
      ? ["all tables in schema public"]
      : [];
  }
  return grant.tables.filter((table) =>
    POST_BOOTSTRAP_MUTABLE_PROJECTION_TABLES.has(table),
  );
};

const collectRlsGrantState = () => {
  let rlsTables: RlsTableIntroduction[] = [];
  const droppedTables = new Set<string>();
  const explicitGrantMigrationsByTable = new Map<string, string[]>();
  const selectOnlyMutationGrants: string[] = [];
  const appendOnlyMutationGrants: string[] = [];
  const unexpectedDynamicGrantSites: string[] = [];
  const mutableProjectionExcessGrants: string[] = [];
  const columnMutableExcessGrants: string[] = [];
  const columnScopedWriteExcessGrants: string[] = [];
  const columnSelectExcessGrants: string[] = [];

  for (const path of migrationSqlFiles()) {
    const migration = nodePath.basename(nodePath.resolve(path, ".."));
    const contents = readFileSync(path, "utf-8");
    const statements = sqlStatements(contents);

    for (const site of dynamicGrantSites({ contents, migration })) {
      if (!AUDITED_DYNAMIC_GRANT_SITES.has(site)) {
        unexpectedDynamicGrantSites.push(site);
      }
    }

    for (const statement of statements) {
      const dropped = droppedTableNames(statement);
      if (dropped.length > 0) {
        for (const table of dropped) {
          droppedTables.add(table);
        }
        rlsTables = rlsTables.filter(({ table }) => !dropped.includes(table));
      }

      const rlsTable = enableRlsTableName(statement);
      if (rlsTable) {
        // A table recreated after a drop is present again.
        droppedTables.delete(rlsTable);
      }
      if (
        rlsTable &&
        migration !== BOOTSTRAP_MIGRATION &&
        !BOOTSTRAP_COVERED_RLS_MIGRATIONS.has(migration) &&
        !POST_BOOTSTRAP_DENY_STELLA_TABLES.has(rlsTable)
      ) {
        rlsTables.push({ migration, table: rlsTable });
      }

      for (const table of explicitStellaGrantTables(statement)) {
        const migrations = explicitGrantMigrationsByTable.get(table) ?? [];
        migrations.push(migration);
        explicitGrantMigrationsByTable.set(table, migrations);
      }

      const grant = stellaTableGrant(statement);
      if (grant === null) {
        continue;
      }
      for (const target of selectOnlyMutationTargets(grant)) {
        selectOnlyMutationGrants.push(`${migration}: ${target}`);
      }
      for (const target of appendOnlyMutationTargets(grant)) {
        appendOnlyMutationGrants.push(`${migration}: ${target}`);
      }
      for (const target of mutableProjectionExcessGrantTargets(grant)) {
        mutableProjectionExcessGrants.push(`${migration}: ${target}`);
      }
      for (const target of columnMutableExcessGrantTargets(grant)) {
        columnMutableExcessGrants.push(`${migration}: ${target}`);
      }
      for (const target of columnScopedWriteExcessGrantTargets(grant)) {
        columnScopedWriteExcessGrants.push(`${migration}: ${target}`);
      }
      for (const target of columnSelectExcessGrantTargets(grant)) {
        columnSelectExcessGrants.push(`${migration}: ${target}`);
      }
    }
  }

  return {
    droppedTables,
    explicitGrantMigrationsByTable,
    rlsTables,
    selectOnlyMutationGrants,
    appendOnlyMutationGrants,
    unexpectedDynamicGrantSites,
    mutableProjectionExcessGrants,
    columnMutableExcessGrants,
    columnScopedWriteExcessGrants,
    columnSelectExcessGrants,
  };
};

describe("RLS table grants", () => {
  test("the public sanctions reader can be assumed by the application connection", () => {
    const migration = readFileSync(
      nodePath.join(
        DRIZZLE_DIR,
        "20261003122400_public_sanctions_reader/migration.sql",
      ),
      "utf-8",
    );
    expect(migration).toContain(
      "NOT pg_has_role(CURRENT_USER, 'stella_public_sanctions_reader', 'SET')",
    );
    expect(migration).toContain(
      "EXECUTE format('GRANT stella_public_sanctions_reader TO %I WITH SET TRUE, INHERIT FALSE', CURRENT_USER)",
    );
  });

  test("rejects dynamic grants outside the exact deployed allowlist", () => {
    expect(
      dynamicGrantSites({
        contents:
          "EXECUTE format($grant$GRANT UPDATE ON TABLE %I TO stella$grant$, table_name);",
        migration: "future_migration",
      }),
    ).toEqual([
      "future_migration: EXECUTE format($grant$GRANT UPDATE ON TABLE %I TO stella$grant$, table_name)",
    ]);
    expect(
      dynamicGrantSites({
        contents:
          "EXECUTE 'GRANT UPDATE ON TABLE case_law_index_jobs TO stella';",
        migration: "future_migration",
      }),
    ).toEqual([
      "future_migration: EXECUTE 'GRANT UPDATE ON TABLE case_law_index_jobs TO stella'",
    ]);
    expect(collectRlsGrantState().unexpectedDynamicGrantSites).toEqual([]);
  });

  test("classifies stella in a grantee list but not as the grantor", () => {
    expect(
      stellaTableGrant(
        "GRANT SELECT, UPDATE ON TABLE classified_table TO stella, another_role WITH GRANT OPTION",
      ),
    ).toEqual({
      type: "tables",
      privileges: new Set(["select", "update"]),
      tables: ["classified_table"],
    });
    expect(
      stellaTableGrant(
        'GRANT SELECT, UPDATE ON TABLE classified_table TO stella, "read TO audit", "read WITH GRANT OPTION audit" GRANTED BY owner',
      ),
    ).toEqual({
      type: "tables",
      privileges: new Set(["select", "update"]),
      tables: ["classified_table"],
    });
    expect(
      stellaTableGrant(
        'GRANT SELECT, UPDATE ON TABLE classified_table, "straße" TO stella',
      ),
    ).toEqual({
      type: "tables",
      privileges: new Set(["select", "update"]),
      tables: ["classified_table", "straße"],
    });
    expect(
      stellaTableGrant("GRANT SELECT, UPDATE ON classified_table TO PUBLIC"),
    ).toEqual({
      type: "tables",
      privileges: new Set(["select", "update"]),
      tables: ["classified_table"],
    });
    expect(
      stellaTableGrant(
        "GRANT SELECT ON TABLE classified_table TO another_role GRANTED BY stella",
      ),
    ).toBeNull();
    const schemaWideMutation = stellaTableGrant(
      "GRANT UPDATE ON ALL TABLES IN SCHEMA public TO PUBLIC",
    );
    expect(schemaWideMutation).toEqual({
      type: "all_tables_in_schema",
      privileges: new Set(["update"]),
      schemas: ["public"],
    });
    if (schemaWideMutation !== null) {
      expect(selectOnlyMutationTargets(schemaWideMutation)).toEqual([
        "all tables in schema public",
      ]);
    }
  });

  test("SELECT-only tables never grant mutation privileges to stella", () => {
    expect(collectRlsGrantState().selectOnlyMutationGrants).toEqual([]);
  });

  test("append-only tables never grant other mutations to stella", () => {
    expect(collectRlsGrantState().appendOnlyMutationGrants).toEqual([]);
  });

  test("mutable projections grant only SELECT, INSERT and UPDATE", () => {
    expect(collectRlsGrantState().mutableProjectionExcessGrants).toEqual([]);
    expect(
      explicitStellaGrantTables(
        "GRANT SELECT, INSERT, UPDATE ON TABLE time_entry_timer_states TO stella",
      ),
    ).toEqual(["time_entry_timer_states"]);
    const excessive = stellaTableGrant(
      "GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE time_entry_timer_states TO stella",
    );
    expect(excessive).not.toBeNull();
    if (excessive !== null) {
      expect(mutableProjectionExcessGrantTargets(excessive)).toEqual([
        "time_entry_timer_states",
      ]);
    }
  });

  test("column-scoped writers grant exactly their named insert and update columns", () => {
    const insertColumns = `"organization_id", "item_kind", "item_id", "skill_id", "template_id", "playbook_id", "style_set_id", "refresh_due_at"`;
    expect(
      explicitStellaGrantTables(
        `GRANT SELECT, INSERT (${insertColumns}), UPDATE ("refresh_due_at") ON TABLE "library_usage_items" TO stella`,
      ),
    ).toEqual(["library_usage_items"]);
    for (const widened of [
      `GRANT SELECT, INSERT, UPDATE ("refresh_due_at") ON TABLE "library_usage_items" TO stella`,
      `GRANT SELECT, INSERT (${insertColumns}), UPDATE ("refresh_due_at", "uses_90d") ON TABLE "library_usage_items" TO stella`,
      `GRANT SELECT, INSERT (${insertColumns}, "uses_90d"), UPDATE ("refresh_due_at") ON TABLE "library_usage_items" TO stella`,
      `GRANT SELECT, INSERT (${insertColumns}), UPDATE ("refresh_due_at"), DELETE ON TABLE "library_usage_items" TO stella`,
    ]) {
      expect(explicitStellaGrantTables(widened)).toEqual([]);
    }
  });

  test("a column-scoped write never counts as the grant of a table outside the column-scoped classes", () => {
    expect(
      explicitStellaGrantTables(
        'GRANT SELECT, INSERT ("x") ON TABLE "time_entry_timer_states" TO stella',
      ),
    ).toEqual([]);
    // select-only table
    expect(
      explicitStellaGrantTables(
        `GRANT SELECT, INSERT ("x") ON TABLE "organization_file_usage" TO stella`,
      ),
    ).toEqual([]);
    // insert-only table
    expect(
      explicitStellaGrantTables(
        'GRANT INSERT ("x") ON TABLE "system_audit_runs" TO stella',
      ),
    ).toEqual([]);
    expect(
      explicitStellaGrantTables(
        'GRANT INSERT, UPDATE ("x") ON TABLE "system_audit_runs" TO stella',
      ),
    ).toEqual([]);
    // full-DML table
    expect(
      explicitStellaGrantTables(
        'GRANT SELECT, INSERT ("x"), UPDATE, DELETE ON TABLE "some_table" TO stella',
      ),
    ).toEqual([]);
  });

  test.each([...REPLACE_ONLY_TABLES])(
    "%s grants only the operations needed for replacement",
    (table) => {
      const target = `ON TABLE ${table} TO stella`;
      expect(
        explicitStellaGrantTables(`GRANT SELECT, INSERT, DELETE ${target}`),
      ).toEqual([table]);
      expect(
        explicitStellaGrantTables(
          `GRANT SELECT, INSERT, UPDATE, DELETE ${target}`,
        ),
      ).toEqual([]);
    },
  );

  test("post-bootstrap RLS tables explicitly grant stella table privileges", () => {
    const { explicitGrantMigrationsByTable, rlsTables } =
      collectRlsGrantState();

    const missingGrants = rlsTables
      .filter(
        ({ migration, table }) =>
          !explicitGrantMigrationsByTable
            .get(table)
            ?.some((grantMigration) => grantMigration >= migration),
      )
      .map(({ migration, table }) => `${migration}: ${table}`);

    expect(missingGrants).toEqual([]);
  });

  test("the request role can read only the named continuation progress columns", () => {
    const table = "case_law_reconciliation_walks";
    const target = `ON TABLE "${table}" TO stella`;
    const columns =
      "source_id, slice, phase, pages_done, total_pages, expires_at";
    expect(
      explicitStellaGrantTables(`GRANT SELECT (${columns}) ${target}`),
    ).toEqual([table]);
    expect(
      explicitStellaGrantTables(`GRANT SELECT (source_id) ${target}`),
    ).toEqual([]);
    for (const privileges of [
      "SELECT",
      "SELECT (reader_revision)",
      `SELECT (${columns}), UPDATE (phase)`,
    ]) {
      const grant = stellaTableGrant(`GRANT ${privileges} ${target}`);
      expect(
        grant === null ? [] : columnSelectExcessGrantTargets(grant),
      ).toEqual([table]);
    }
    expect(collectRlsGrantState().columnSelectExcessGrants).toEqual([]);
  });

  test("column-scoped delivery writers cannot gain credential or access-stamp updates", () => {
    expect(collectRlsGrantState().columnMutableExcessGrants).toEqual([]);
    const limited =
      'GRANT SELECT, INSERT, UPDATE ("delivery_status", "failed_recipients", "revoked_at", "revoked_by_user_id") ON TABLE "invoice_sends" TO stella';
    expect(explicitStellaGrantTables(limited)).toEqual(["invoice_sends"]);
    for (const statement of [
      'GRANT SELECT, INSERT, UPDATE ON TABLE "invoice_sends" TO stella',
      'GRANT UPDATE ("first_viewed_at") ON TABLE "invoice_sends" TO stella',
      'GRANT UPDATE ("token_hash") ON TABLE "invoice_sends" TO PUBLIC',
      'GRANT DELETE ON TABLE "invoice_sends" TO stella',
    ]) {
      const grant = stellaTableGrant(statement);
      expect(grant).not.toBeNull();
      if (grant !== null) {
        expect(columnMutableExcessGrantTargets(grant)).toEqual([
          "invoice_sends",
        ]);
      }
    }
  });

  test("a skill grant changes only its tier", () => {
    const target = 'ON TABLE "agent_skill_grants" TO stella';
    expect(
      explicitStellaGrantTables(
        `GRANT SELECT, INSERT, UPDATE ("tier"), DELETE ${target}`,
      ),
    ).toEqual(["agent_skill_grants"]);
    for (const privileges of ["UPDATE", 'UPDATE ("grantee_user_id")', "ALL"]) {
      const grant = stellaTableGrant(`GRANT ${privileges} ${target}`);
      expect(
        grant === null ? [] : columnMutableExcessGrantTargets(grant),
      ).toEqual(["agent_skill_grants"]);
    }
  });

  test("column-scoped write tables cannot gain writes past their declared columns", () => {
    expect(collectRlsGrantState().columnScopedWriteExcessGrants).toEqual([]);
    const approved =
      'GRANT SELECT, INSERT ("organization_id", "item_kind", "item_id", "skill_id", "template_id", "playbook_id", "style_set_id", "refresh_due_at"), UPDATE ("refresh_due_at") ON TABLE "library_usage_items" TO stella';
    const approvedGrant = stellaTableGrant(approved);
    expect(approvedGrant).not.toBeNull();
    if (approvedGrant !== null) {
      expect(columnScopedWriteExcessGrantTargets(approvedGrant)).toEqual([]);
    }
    for (const statement of [
      'GRANT UPDATE ("uses_90d") ON TABLE "library_usage_items" TO stella',
      'GRANT INSERT ("people_90d") ON TABLE "library_usage_items" TO stella',
      'GRANT UPDATE ON TABLE "library_usage_items" TO stella',
      'GRANT INSERT ON TABLE "library_usage_items" TO PUBLIC',
      'GRANT DELETE ON TABLE "library_usage_items" TO stella',
    ]) {
      const grant = stellaTableGrant(statement);
      expect(grant).not.toBeNull();
      if (grant !== null) {
        expect(columnScopedWriteExcessGrantTargets(grant)).toEqual([
          "library_usage_items",
        ]);
      }
    }
  });

  test("the classification sets name no table a migration has dropped", () => {
    const { droppedTables } = collectRlsGrantState();

    expect(
      [
        ...POST_BOOTSTRAP_SELECT_ONLY_TABLES,
        ...POST_BOOTSTRAP_APPEND_ONLY_TABLES,
        ...POST_BOOTSTRAP_INSERT_ONLY_TABLES,
        ...POST_BOOTSTRAP_SCOPED_HANDOFF_TABLES,
        ...REPLACE_ONLY_TABLES,
        ...POST_BOOTSTRAP_MUTABLE_PROJECTION_TABLES,
        ...POST_BOOTSTRAP_COLUMN_MUTABLE_TABLES.keys(),
        ...POST_BOOTSTRAP_COLUMN_SCOPED_WRITE_TABLES.keys(),
        ...POST_BOOTSTRAP_COLUMN_SELECT_TABLES.keys(),
        ...POST_BOOTSTRAP_DENY_STELLA_TABLES,
      ].filter((table) => droppedTables.has(table)),
    ).toEqual([]);
  });

  test("deny-stella control-plane tables revoke privileges and keep them revoked", () => {
    const revokedTables = new Set<string>();
    const grantsAfterRevoke: string[] = [];

    for (const path of migrationSqlFiles()) {
      for (const statement of sqlStatements(readFileSync(path, "utf-8"))) {
        const grant = stellaTableGrant(statement);
        const schemaGrant =
          grant?.type === "all_tables_in_schema" &&
          grant.schemas.includes("public");
        const tableGrants = grant?.type === "tables" ? grant.tables : [];
        const targets = schemaGrant ? revokedTables : tableGrants;
        for (const table of targets) {
          if (
            revokedTables.has(table) &&
            POST_BOOTSTRAP_DENY_STELLA_TABLES.has(table)
          ) {
            grantsAfterRevoke.push(
              `${nodePath.basename(nodePath.dirname(path))}: ${table}`,
            );
          }
        }
        const upper = statement.toUpperCase();
        if (!upper.startsWith("REVOKE ALL PRIVILEGES ON TABLE ")) {
          continue;
        }
        if (!upper.endsWith(" FROM STELLA")) {
          continue;
        }
        const tablesSql = statement.slice(
          "REVOKE ALL PRIVILEGES ON TABLE ".length,
          -" FROM stella".length,
        );
        for (const table of identifierNamesFromSql(tablesSql)) {
          revokedTables.add(table);
        }
      }
    }

    expect(grantsAfterRevoke).toEqual([]);
    for (const table of POST_BOOTSTRAP_DENY_STELLA_TABLES) {
      expect(revokedTables.has(table)).toBe(true);
    }
  });
});
