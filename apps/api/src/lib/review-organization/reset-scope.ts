import { panic, Result } from "better-result";
import { eq, inArray, sql } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";
import type { PgTable } from "drizzle-orm/pg-core";

import { stella, WORKSPACE_ACCESS_MODE } from "@/api/db/rls";
import {
  chatThreads,
  CORRESPONDENCE_REVIEW_RESET_SETTING,
  invoiceAdvanceDeductions,
  organizationSettings,
  userFiles,
  workspaces,
} from "@/api/db/schema";
import { runScopedWorkInTransaction } from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { withOwnerOrganizationScope } from "@/api/lib/db/owner-organization-scope";
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import {
  WORKSPACE_DELETION_RETAINED_STAGES,
  WORKSPACE_DELETION_RETAINED_TABLES,
} from "@/api/lib/organization-storage-teardown";
import { inOrder } from "@/api/lib/review-organization/in-order";
import { isRecord } from "@/api/lib/type-guards";
import { requireNoHold } from "@/api/lib/workspaces/legal-holds/holds";

/**
 * Organization-scoped tables the reset leaves in place, each with its reason.
 * Every other table that holds organization data is cleared: listed in
 * `REVIEW_RESET_CLEARED_TABLES` or `REVIEW_RESET_BILLING_TABLES`, or removed
 * by a cascade from one that is.
 * `reset-scope.test.ts` fails when a table is in neither.
 */

export const REVIEW_RESET_KEPT_TABLES = {
  member: "Membership: the review account stays in its organization.",
  invitation: "Membership: invitations belong to the organization's roster.",
  audit_logs: "Audit trail: append-only, and it records the reset itself.",
  account_exports:
    "Account-owned export ledger: an organization audit archive belongs to the requesting account and keeps no reference to the organization.",
  organization_settings:
    "Keep operator settings. The sweep clears document designs and uploaded stationery separately.",
  agent_skill_law_call_days:
    "Daily spending limit: a reset must not hand out the day's model calls again.",
  sso_provider: "Sign-in configuration set by operators, not reviewer content.",
  organization_sso_policy:
    "Sign-in policy set by operators, not reviewer content.",
  organization_two_factor_policy:
    "Sign-in policy set by operators, not reviewer content.",
  organization_trusted_issuer:
    "Auto-connect issuers trusted by operators, not reviewer content.",
  organization_ai_client_policy:
    "Connection policy set by operators, not reviewer content.",
  organization_sso_domain:
    "Sign-in domain verification records set by operators, not reviewer content.",
  scim_connection_binding:
    "SCIM directory provisioning state managed by @better-auth/scim, not reviewer content.",
  scim_group:
    "SCIM directory provisioning state managed by @better-auth/scim, not reviewer content.",
  scim_group_member:
    "SCIM directory provisioning state managed by @better-auth/scim, not reviewer content.",
  scim_identity_tombstone:
    "SCIM directory provisioning state managed by @better-auth/scim, not reviewer content.",
  scim_managed_connection:
    "SCIM directory provisioning state managed by @better-auth/scim, not reviewer content.",
  scim_managed_connection_event:
    "SCIM directory provisioning state managed by @better-auth/scim, not reviewer content.",
  scim_managed_credential:
    "SCIM directory provisioning state managed by @better-auth/scim, not reviewer content.",
  scim_projection_grant:
    "SCIM directory provisioning state managed by @better-auth/scim, not reviewer content.",
  scim_subject:
    "SCIM directory provisioning state managed by @better-auth/scim, not reviewer content.",
  scim_user:
    "SCIM directory provisioning state managed by @better-auth/scim, not reviewer content.",
  organization_sso_pending_member:
    "Pending SSO membership approval queue managed by operators, not reviewer content.",
  agent_skill_law_member_settings:
    "Whether the account's computer writes law suggestions, not reviewer content.",
  chat_run_on_user_choices:
    "Where the account last ran its chats, not reviewer content.",
  citation_style_user_choices:
    "The account's own citation style, not reviewer content.",
  billing_draft_user_settings:
    "Per-user billing draft consent and preferences, not reviewer content.",
  conflict_checks:
    "Conflict checks are an invitation-only feature the review organization is never granted, so no reviewer can record one there; the table stays empty for it.",
  organization_access_states: "Organization access state, set by operators.",
  organization_configured_access: "Organization access, set by operators.",
  feature_enrolments:
    "The account's own feature preferences; the seed sets the ones it needs.",
  usage_allocations: "Usage ledger: budgets must survive the nightly reset.",
  push_devices:
    "The review account's own phone registrations for alerts; no reviewer content.",
  timer_activity_devices:
    "The review account's own phone registrations for its timer's Lock Screen; no reviewer content.",
  usage_entitlements: "Usage ledger: entitlements are operator-managed.",
  usage_events: "Usage ledger: metered history for budgets and billing.",
  usage_lane_counters: "Usage ledger: rate-limit counters.",
  usage_seat_assignments: "Usage ledger: seat assignment of the member.",
  action_cost_calls: "Usage ledger: action cost history.",
  action_cost_records: "Usage ledger: action cost history.",
  hosted_checkout_claims: "Billing state, never reviewer content.",
  organization_creation_requests:
    "Account-owned creation replay receipts; retaining them prevents duplicate organizations after a content reset.",
  organization_professional_use_acceptances:
    "The organization's professional-use acceptance; written once, never reviewer content.",
  model_run_budgets: "Usage ledger: model run caps.",
  owed_work:
    "Work queue: each row leaves when its work is done, which finds the reset content gone.",
  organization_file_objects:
    "Storage accounting, settled by the cleanup workers as objects are erased.",
  organization_file_usage:
    "Storage accounting, settled by the cleanup workers as objects are erased.",
  buffer_object_cleanup_intents:
    "Storage tombstones: they must outlive the rows they erase.",
  entity_deletion_cleanup_requests:
    "Storage tombstones: they must outlive the rows they erase.",
  agent_skill_original_cleanup_requests:
    "Storage tombstones: they must outlive the rows they erase.",
  template_deletion_cleanup_requests:
    "Storage tombstones: they must outlive the rows they erase.",
  mcp_web_handoff: "Short-lived OAuth state; never reviewer content.",
  mcp_oauth_clients: "OAuth data: never touched by the reset.",
  mcp_oauth_state: "OAuth data: never touched by the reset.",
  mcp_user_connections: "OAuth data: never touched by the reset.",
  service_oauth_clients: "OAuth data: never touched by the reset.",
  oauth_grant_revocations: "OAuth data: never touched by the reset.",
  mcp_connectors: "Integration credentials: never touched by the reset.",
  mcp_connector_authorization_reviews:
    "Integration authorization history: never touched by the reset.",
  sharepoint_connections: "OAuth data: never touched by the reset.",
  sharepoint_oauth_state: "OAuth data: never touched by the reset.",
  organization_tool_credentials:
    "The application cannot write rows here. The reset has read access only.",
  business_registry_credentials:
    "Integration credentials: never touched by the reset.",
  feedback_reports: "Product feedback the operators read.",
  legal_holds:
    "Audited preservation records: an active hold refuses the reset, and a released hold goes with its matter or item.",
  account_deletion_remainders:
    "Work list of deleted accounts whose retained content the scheduler finishes after a release; identifiers only.",
  matter_deletion_remainders:
    "Work list of deleted matters whose retained records the scheduler finishes after a release; identifiers only.",
  chat_content_v3_backfill_receipts:
    "Repair receipts the operators read; identifiers only, never chat content.",
  sanctions_organization_marks:
    "Scheduler-maintained screening state; holds no reviewer content.",
  sanctions_monitoring_backfills:
    "Scheduler-maintained screening state; holds no reviewer content.",
} as const;

/**
 * Organization-scoped tables the reset empties for the review organization,
 * by `organization_id`, in this order: a table that references another
 * without a cascade comes before it (`reset-scope.test.ts` checks the order
 * against the schema). Workspace-only tables go with their matter.
 */
export const REVIEW_RESET_CLEARED_TABLES = [
  "agent_skill_grants",
  "agent_skill_comments",
  "agent_skill_draft_files",
  "agent_skill_proposals",
  "agent_skill_resources",
  "agent_skill_drafts",
  "agent_skill_revisions",
  "skill_blind_tests", // Its texts are its author's private record.
  "skill_builds", // Its sources and checks are its author's private record.
  "agent_skills",
  "ai_execution_records",
  "ai_memories",
  "anonymization_allowlist_entries",
  "anonymization_blacklist_entries",
  "bilingual_translation_rows",
  "bilingual_translation_runs",
  "billing_arrangements",
  // Before billing_codes: firm and client rate lines, which may name a firm
  // code without a cascade, go with their table.
  "rate_tables",
  "billing_codes",
  "case_law_research_answers",
  "case_law_research_columns",
  "chat_command_receipts",
  "chat_run_log_entries",
  "chat_run_logs",
  "chat_queue_holds",
  "chat_queued_messages",
  "chat_kept_queued_messages",
  "chat_subagent_runs",
  "chat_secrets",
  "chat_threads",
  "chat_agent_permissions",
  "chat_browser_site_grants",
  "chat_browser_site_notes",
  "chat_limit_reminders",
  "chat_tool_grants",
  "chat_turns",
  "clause_categories",
  "clause_variants",
  "clause_versions",
  "clauses",
  "contact_extraction_uploads",
  "contact_import_requests",
  "contact_relationships",
  "contact_search_document_preview_passages",
  "contact_search_documents",
  "contacts",
  "correspondence",
  "correspondence_allowed_sender_matters",
  "correspondence_attachments",
  "correspondence_drop_logs",
  "correspondence_filers",
  "desktop_presence",
  "desktop_runner_folder_restores",
  "desktop_runner_runs",
  "desktop_runners",
  "desktop_time_entry_batches",
  "clipboard_pin_envelopes",
  "dictation_learned_fixes",
  "dictation_vocabulary_terms",
  "document_processing_runs",
  "document_reference_counters",
  "document_review_findings",
  "document_review_parties",
  "document_review_reference_passages",
  "document_review_runs",
  "document_translation_runs",
  "document_translation_units",
  "entity_version_ai_summaries",
  "entity_views",
  "extracted_content",
  "extraction_runs",
  "waiting_extraction_starts",
  "file_chat_threads",
  "file_comparison_uploads",
  "flow_definitions",
  "legal_reader_annotations",
  "legal_reader_answers",
  "library_citation_occurrences",
  "library_collection_works",
  "library_collections",
  "library_editions",
  "library_editorial_coverages",
  "library_ingestion_jobs",
  "library_revision_parts",
  "library_revisions",
  "library_sections",
  "library_source_files",
  "library_works",
  "matter_counters",
  "matter_inbound_addresses",
  "notifications",
  "number_series",
  "number_series_allocations",
  "number_series_counters",
  "office_file_evidence",
  "organization_data_exports",
  "organization_groups", // Group memberships cascade with their group.
  "organization_letterheads",
  "pending_uploads",
  "playbook_definition_versions",
  "playbook_definitions",
  "request_idempotency_receipts",
  "sanctions_contact_marks",
  "sanctions_contact_matches",
  "sanctions_contact_screenings",
  "sanctions_screening_events",
  "saved_searches",
  "saved_time_narratives",
  "scout_runs",
  "search_document_preview_passages",
  "search_documents",
  "search_history_entries",
  "search_history_country_clears",
  "search_history_tombstones",
  "search_history_owners",
  "search_projection_repair_queue",
  "seller_profiles",
  "signal_events",
  "signals",
  "style_sets",
  "template_categories",
  "template_chat_threads",
  "template_clauses",
  "template_fills",
  "template_lookup_format_user_defaults",
  "template_lookup_formats",
  "template_persistence_requests",
  "template_recipes",
  "template_versions",
  "templates",
  "time_daily_targets",
  "time_entry_suggestions",
  "time_entry_timer_states",
  "time_timer_confirmations",
  "time_timers",
  "vat_rates",
  "workspace_contacts",
  "workspace_search_document_preview_passages",
  "workspace_search_documents",
  "workspace_view_templates",
  // Referenced without a cascade by tables above.
  "correspondence_allowed_senders",
  "document_types",
] as const;

/**
 * Cleared tables the sweep empties in one statement, each group contiguous in
 * the sweep order. A group's members are all deleted on the owner connection,
 * or all in the one member-scoped transaction; the sweep refuses a group that
 * mixes the two.
 */
export const REVIEW_RESET_SHARED_STATEMENTS: readonly (readonly (typeof REVIEW_RESET_CLEARED_TABLES)[number][])[] =
  [
    // Include all-skills grants, which have no individual skill to cascade from.
    ["agent_skill_grants", "agent_skill_comments", "agent_skill_draft_files"],
    // A skill's unpublished text, its earlier versions and the records of
    // building it: none references another, and all go before the skills they
    // point at.
    [
      "agent_skill_drafts",
      "agent_skill_revisions",
      "skill_blind_tests",
      "skill_builds",
    ],
    // Clear both independent anonymization lists in one owner statement.
    ["anonymization_allowlist_entries", "anonymization_blacklist_entries"],
    ["clipboard_pin_envelopes", "dictation_learned_fixes"],
    // Independent document review rows share the owner scope. Delete the
    // runs afterwards so their cascades cannot affect the per-table counts.
    [
      "document_review_findings",
      "document_review_parties",
      "document_review_reference_passages",
    ],
    // Table runs and the starts waiting for one: neither references the other.
    ["extraction_runs", "waiting_extraction_starts"],
    // A desktop's presence and its runner rows: device bookkeeping the owner
    // removes directly, with the runs' commands and events by cascade.
    [
      "desktop_presence",
      "desktop_runner_folder_restores",
      "desktop_runner_runs",
      "desktop_runners",
    ],
    // The member's own chat settings: standing approvals for websites, for
    // tools and for the agents on their computers, the agent's notes about
    // websites, and usage limit reminders, all keyed on the same member and
    // organization.
    [
      "chat_agent_permissions",
      "chat_browser_site_grants",
      "chat_browser_site_notes",
      "chat_limit_reminders",
      "chat_tool_grants",
    ],
    // A chat's command receipts, run logs, queue and subagent runs: rows of
    // the organization's chats that the owner removes directly, in one
    // statement.
    [
      "chat_command_receipts",
      "chat_run_log_entries",
      "chat_run_logs",
      "chat_queue_holds",
      "chat_queued_messages",
      "chat_kept_queued_messages",
      "chat_subagent_runs",
    ],
    // Independent search history deletion barriers under one owner policy.
    ["search_history_country_clears", "search_history_tombstones"],
    // Legal reader and organization-wide internal library tables, removed
    // together in one statement.
    [
      "legal_reader_annotations",
      "legal_reader_answers",
      "library_citation_occurrences",
      "library_collection_works",
      "library_collections",
      "library_editions",
      "library_editorial_coverages",
      "library_ingestion_jobs",
      "library_revision_parts",
      "library_revisions",
      "library_sections",
      "library_source_files",
      "library_works",
    ],
  ];

/**
 * Matters leave through the authorized matter deletion before the sweep runs
 * (its own coverage test proves what goes with a matter); the sweep only runs
 * once none is left.
 */
export const REVIEW_RESET_MATTER_TABLE = "workspaces";

/** Tables without an organization column the sweep empties by hand first. */
export const REVIEW_RESET_MANUAL_TABLES = ["user_files"] as const;

const retainedTables: ReadonlySet<PgTable> = new Set(
  WORKSPACE_DELETION_RETAINED_TABLES,
);

const isBillingRoot = (table: PgTable) =>
  !getTableConfig(table).foreignKeys.some(
    (key) =>
      key.onDelete === "cascade" &&
      key.reference().foreignTable !== table &&
      retainedTables.has(key.reference().foreignTable),
  );

/**
 * Rows that cascade from one billing document but hold a restrictive
 * reference to another: a final invoice's advance deductions name the
 * advance they deduct (`ON DELETE NO ACTION`). A cascade removes them only
 * when the statement's triggers run, so the advance's reference check could
 * still find them; the reset deletes them by name in the statement that
 * deletes their documents. They force row security, so the billing
 * transaction opens the owner reset fence their policies read.
 */
export const REVIEW_RESET_BILLING_DEPENDENTS: readonly PgTable[] = [
  invoiceAdvanceDeductions,
];

const cascadesFromStage = (table: PgTable, stage: readonly PgTable[]) =>
  getTableConfig(table).foreignKeys.some(
    (key) =>
      key.onDelete === "cascade" &&
      stage.includes(key.reference().foreignTable),
  );

/**
 * Billing records outlive an authorized matter deletion, which refuses a
 * matter that still has them (`WORKSPACE_DELETION_RETAINED_TABLES`), so the
 * reset empties them before the matters, as the owner, stage by stage
 * (`WORKSPACE_DELETION_RETAINED_STAGES`). Only the roots and the dependents
 * that must leave in their statement are named: a retained table that
 * cascades from another goes with it.
 */
export const REVIEW_RESET_BILLING_STAGES =
  WORKSPACE_DELETION_RETAINED_STAGES.map((stage) =>
    [
      ...REVIEW_RESET_BILLING_DEPENDENTS.filter((dependent) =>
        cascadesFromStage(dependent, stage),
      ),
      ...stage.filter(isBillingRoot),
    ].map((table) => getTableConfig(table).name),
  );

export const REVIEW_RESET_BILLING_TABLES = REVIEW_RESET_BILLING_STAGES.flat();

/**
 * Delete the organization's rows from `names` in one statement, so
 * restrictive references among them are checked once all are gone. Returns
 * the rows removed per table.
 */
const removeOrganizationRows = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
  names: readonly string[],
): Promise<Map<string, number>> => {
  const removals = names.map((name, index) => ({
    name,
    alias: sql.identifier(`removed_${index}`),
  }));
  // audit: skip - one step of the reset's table deletes; totals go to the system audit
  const rows = executedRows(
    await tx.execute(
      sql`WITH ${sql.join(
        removals.map(
          ({ name, alias }) =>
            sql`${alias} AS (DELETE FROM ${sql.identifier(name)} WHERE organization_id = ${organizationId} RETURNING 1)`,
        ),
        sql`, `,
      )} SELECT ${sql.join(
        removals.map(
          ({ name, alias }) =>
            sql`(SELECT count(*)::int FROM ${alias}) AS ${sql.identifier(name)}`,
        ),
        sql`, `,
      )}`,
    ),
  );
  const counts = rows.at(0);
  return new Map(
    removals.map(({ name }) => [
      name,
      isRecord(counts) && typeof counts[name] === "number" ? counts[name] : 0,
    ]),
  );
};

/**
 * Empty the review organization's billing records while its matters still
 * stand, so the authorized matter deletion that follows can take them: one
 * statement per stage. A named table that forces row security on its owner
 * admits the owner's delete through its review reset policies, so the caller
 * opens the owner reset fence for `organizationId` in the transaction first
 * (the membership fence's read does; `reset-scope.test.ts`). Returns the rows
 * removed per table.
 */
export const clearReviewOrganizationBilling = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
): Promise<Map<string, number>> => {
  const removed = new Map<string, number>();
  const cleared = await inOrder(REVIEW_RESET_BILLING_STAGES, async (stage) => {
    for (const [name, rows] of await removeOrganizationRows(
      tx,
      organizationId,
      stage,
    )) {
      removed.set(name, rows);
    }
    return Result.ok(undefined);
  });
  cleared.unwrap("The billing stages report no errors");
  return removed;
};

/**
 * Empty every cleared table for one organization, in the owner transaction
 * that already recorded the organization's storage erasure. Returns the rows
 * removed per table.
 */
export const sweepReviewOrganization = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
  userId: SafeId<"user">,
): Promise<Map<string, number>> => {
  const hold = await requireNoHold({
    tx,
    organizationId,
    target: { type: "organization" },
  });
  if (hold.isErr()) {
    abortTransaction(hold.error);
  }
  // audit: skip - the reset sweep; the run's totals go to the system audit
  const removed = new Map<string, number>();
  // Clear references before deleting the named letterheads and style sets.
  await tx
    .update(organizationSettings)
    .set({
      savedDesigns: [],
      letterheadDocx: null,
      letterheadRevision: Bun.randomUUIDv7(),
      updatedAt: new Date(),
    })
    .where(eq(organizationSettings.organizationId, organizationId));
  // Chat attachments name no organization; their rows hold their threads
  // (`user_files.thread_id` restricts), and the storage census already
  // recorded their objects. The organization deletion removes them the same way.
  const attachments = await tx
    .delete(userFiles)
    .where(
      inArray(
        userFiles.threadId,
        tx
          .select({ id: chatThreads.id })
          .from(chatThreads)
          .where(eq(chatThreads.organizationId, organizationId)),
      ),
    )
    .returning({ id: userFiles.id });
  removed.set("user_files", attachments.length);
  // One statement opens the correspondence reset fence and shares the catalog
  // and workspace snapshot, saving round trips in the reset's fixed statement
  // budget. The fence names the organization before any delete below runs.
  const [census] = await tx
    .select({
      correspondenceResetFence: sql<string>`pg_catalog.set_config(${CORRESPONDENCE_REVIEW_RESET_SETTING.organizationId}, ${organizationId}, true)`,
      workspaceIds: sql<SafeId<"workspace">[]>`ARRAY(
        SELECT ${workspaces.id}
        FROM ${workspaces}
        WHERE ${workspaces.organizationId} = ${organizationId}
      )`,
      applicationTableNames: sql<string[]>`ARRAY(
        SELECT c.relname::text
        FROM pg_catalog.pg_class c
        INNER JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema()
          AND c.relforcerowsecurity
          AND has_table_privilege(${stella.name}, c.oid, 'DELETE')
          AND NOT EXISTS (
            SELECT 1
            FROM pg_catalog.pg_policy policy
            WHERE policy.polrelid = c.oid
              AND policy.polcmd IN ('*', 'd')
              AND policy.polpermissive
              AND 0 = ANY(policy.polroles)
              AND strpos(pg_catalog.pg_get_expr(policy.polqual, policy.polrelid), 'CURRENT_USER') > 0
              AND strpos(pg_catalog.pg_get_expr(policy.polqual, policy.polrelid), 'pg_get_userbyid') > 0
          )
      )`,
      organizationScopedOwnerTableNames: sql<string[]>`ARRAY(
        SELECT DISTINCT c.relname::text
        FROM pg_catalog.pg_class c
        INNER JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        INNER JOIN pg_catalog.pg_policy policy ON policy.polrelid = c.oid
        WHERE n.nspname = current_schema()
          AND c.relforcerowsecurity
          AND policy.polcmd IN ('*', 'd')
          AND policy.polpermissive
          AND 0 = ANY(policy.polroles)
          AND strpos(pg_catalog.pg_get_expr(policy.polqual, policy.polrelid), 'CURRENT_USER') > 0
          AND strpos(pg_catalog.pg_get_expr(policy.polqual, policy.polrelid), 'pg_get_userbyid') > 0
          AND strpos(pg_catalog.pg_get_expr(policy.polqual, policy.polrelid), 'app.organization_id') > 0
      )`,
    })
    .from(sql`(SELECT 1) AS census`);
  if (census === undefined) {
    return panic("Reset table census returned no result");
  }
  const {
    applicationTableNames,
    organizationScopedOwnerTableNames,
    workspaceIds,
  } = census;
  const applicationTables = new Set(applicationTableNames);
  const organizationScopedOwnerTables = new Set(
    organizationScopedOwnerTableNames,
  );
  const swept = await inOrder(REVIEW_RESET_CLEARED_TABLES, async (name) => {
    const shared = REVIEW_RESET_SHARED_STATEMENTS.find((group) =>
      group.includes(name),
    );
    if (shared !== undefined && shared[0] !== name) {
      // Removed by the statement its group's first table runs.
      return Result.ok(undefined);
    }
    const names: readonly string[] = shared ?? [name];
    const clear = async (deleteTx: Transaction) => {
      const rows = await removeOrganizationRows(
        deleteTx,
        organizationId,
        names,
      );
      for (const cleared of names) {
        removed.set(cleared, rows.get(cleared) ?? 0);
      }
    };
    if (shared !== undefined) {
      const scoped = shared.filter((member) => applicationTables.has(member));
      if (scoped.length === 0) {
        await clear(tx);
        return Result.ok(undefined);
      }
      if (scoped.length !== shared.length) {
        return panic(
          "A shared reset statement mixes member-scoped and owner tables",
        );
      }
      await runScopedWorkInTransaction({
        tx,
        organizationId,
        userId,
        workspaceScope: {
          type: WORKSPACE_ACCESS_MODE.explicit,
          workspaceIds,
        },
        fn: clear,
      });
      return Result.ok(undefined);
    }
    // Explicit owner cleanup policies cover user and feature-hidden rows.
    // The remaining application policies use the entire organization matter set.
    if (applicationTables.has(name)) {
      await runScopedWorkInTransaction({
        tx,
        organizationId,
        userId,
        workspaceScope: {
          type: WORKSPACE_ACCESS_MODE.explicit,
          workspaceIds,
        },
        fn: clear,
      });
      return Result.ok(undefined);
    }
    // An owner policy that names the organization (contacts) admits the
    // owner inside that organization only.
    if (organizationScopedOwnerTables.has(name)) {
      await withOwnerOrganizationScope(tx, organizationId, clear);
      return Result.ok(undefined);
    }
    await clear(tx);
    return Result.ok(undefined);
  });
  swept.unwrap("The sweep's table deletes report no errors");
  await tx.execute(
    sql`SELECT set_config(${CORRESPONDENCE_REVIEW_RESET_SETTING.organizationId}, '', true)`,
  );
  return removed;
};
