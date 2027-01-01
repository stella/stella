import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { getColumnTable, is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import nodePath from "node:path";

import * as agentAuthSchema from "@/api/db/agent-auth-schema";
import * as authSchema from "@/api/db/auth-schema";
import * as schema from "@/api/db/schema";
import {
  ACCOUNT_DELETION_MANUAL_TABLES,
  ACCOUNT_DELETION_NON_FK_OWNERSHIP,
} from "@/api/lib/account-deletion-steps";
import { ACCOUNT_DELETION_PERSON_COLUMNS } from "@/api/tests/helpers/account-deletion-person-columns";
import { RETAINED_USER_ATTRIBUTION_COLUMNS } from "@/api/tests/helpers/user-attribution-retention";

// ── Account-deletion FK coverage guard ──────────────────────────────────
//
// `verifyAndDeleteUser` (delete-account.ts) never hard-deletes the `user`
// row itself — it's a soft delete (anonymize + `deletedAt`). But every
// *other* table that references `user` needs an explicit decision: either
// a step in `account-deletion-steps.ts` deletes / reassigns / nulls the
// user's rows there, or the reference is
// deliberately retained forever (documented in
// `ACCOUNT_DELETION_KNOWN_GAPS` below).
//
// The risk this guards against: someone adds a new table with a foreign
// key to `user`, forgets to wire it into account deletion, and the table
// silently accumulates orphaned rows tied to deleted accounts. This test
// enumerates every direct FK to `user` from Drizzle's schema metadata (no
// live DB needed — see `getTableConfig`) and fails if a new, unhandled one
// shows up.

type UserForeignKey = {
  tableName: string;
  columnName: string;
  onDelete: string | undefined;
};

type KnownGap = {
  table: string;
  column: string;
  onDelete: string;
  /**
   * Why this FK is not (yet) covered by a deletion step. Every entry here
   * was a pre-existing state at the time this guard was introduced —
   * confirm with a human whether it's an intentional, permanent retention
   * (audit/billing/authorship-attribution records, following the "user row
   * retained for historical attribution" pattern documented in
   * delete-account.ts) before treating it as settled.
   */
  note: string;
};

/**
 * Tables with a direct FK to `user` that intentionally have no deletion
 * step. Each entry must still reference `user`
 * (checked below) so this list cannot silently accumulate stale rows for
 * tables that were fixed or renamed.
 *
 * TODO(account-deletion): every entry below needs a human decision — see
 * the final report of the PR that introduced this guard for full FK
 * details and a proposed classification per table. Either:
 *   (a) add a deletion/anonymization step in account-deletion-steps.ts and
 *       remove the entry here, or
 *   (b) confirm the retention is intentional and leave it here with a
 *       clear reason (already the case for all current entries).
 */
const ACCOUNT_DELETION_KNOWN_GAPS: readonly KnownGap[] = [
  {
    table: "organization_tool_credentials",
    column: "updated_by",
    onDelete: "set null",
    note: "The firm retains its key and attribution to the anonymized account. Deleting the user row clears the actor.",
  },
  {
    table: "account_audit_logs",
    column: "user_id",
    onDelete: "restrict",
    note: "Append-only account lifecycle events retain the soft-deleted account identifier for historical attribution; no exported content is recorded.",
  },
  {
    table: "account_deletion_remainders",
    column: "user_id",
    onDelete: "restrict",
    note: "Written by the account's own deletion for content a legal hold retains; legalHolds.finishAccountDeletions deletes it with the last of that content.",
  },
  {
    table: "account_deletion_requests",
    column: "user_id",
    onDelete: "restrict",
    note: "The account-deletion audit/tracking record itself, inserted by verifyAndDeleteUser in the same transaction it belongs to. Not user-owned data to purge — expected to persist referencing the (soft-deleted) user.",
  },
  {
    table: "case_law_matter_links",
    column: "linked_by",
    onDelete: "restrict",
    note: "Provenance of who linked a case-law citation to a matter (workspace-owned record, not personal data). Likely intentional per the historical-attribution pattern, unconfirmed.",
  },
  {
    table: "legislation_matter_links",
    column: "linked_by",
    onDelete: "restrict",
    note: "Provenance of who linked a statute provision to a matter; the workspace owns the link and retains its historical attribution.",
  },
  {
    table: "clauses",
    column: "created_by",
    onDelete: "restrict",
    note: "Clause authorship attribution (workspace-owned content). Likely intentional per the historical-attribution pattern, unconfirmed.",
  },
  {
    table: "clauses",
    column: "updated_by",
    onDelete: "restrict",
    note: "Clause last-editor attribution, kept like its created_by: account deletion soft-deletes the user row, and the library shows a departed editor as no one.",
  },
  {
    table: "playbook_definition_versions",
    column: "created_by",
    onDelete: "restrict",
    note: "Playbook version authorship attribution. Likely intentional per the historical-attribution pattern, unconfirmed.",
  },
  {
    table: "style_sets",
    column: "created_by",
    onDelete: "restrict",
    note: "Style set authorship attribution. Likely intentional per the historical-attribution pattern, unconfirmed.",
  },
  {
    table: "style_sets",
    column: "updated_by",
    onDelete: "restrict",
    note: "Style set last-editor attribution, kept like its created_by: account deletion soft-deletes the user row, and the library shows a departed editor as no one.",
  },
  {
    table: "template_fills",
    column: "user_id",
    onDelete: "restrict",
    note: 'Template-fill usage record — schema comment marks the table "Template Fills (analytics)"; it holds counters, not document content. Likely intentional retention, unconfirmed.',
  },
  {
    table: "template_recipes",
    column: "created_by",
    onDelete: "restrict",
    note: "Template recipe authorship attribution. Likely intentional per the historical-attribution pattern, unconfirmed.",
  },
  {
    table: "template_versions",
    column: "created_by",
    onDelete: "restrict",
    note: "Template version authorship attribution. Likely intentional per the historical-attribution pattern, unconfirmed.",
  },
  {
    table: "library_collection_works",
    column: "added_by",
    onDelete: "restrict",
    note: "Organization-wide library collection membership attribution; retained for provenance when a former member deletes their account.",
  },
  {
    table: "library_collections",
    column: "created_by",
    onDelete: "restrict",
    note: "Organization-wide library collection authorship attribution; retained for provenance when a former member deletes their account.",
  },
  {
    table: "library_editions",
    column: "created_by",
    onDelete: "restrict",
    note: "Organization-wide library edition upload attribution; retained for provenance when a former member deletes their account.",
  },
  {
    table: "library_editions",
    column: "updated_by",
    onDelete: "restrict",
    note: "Organization-wide library edition last-editor attribution; retained for provenance when a former member deletes their account.",
  },
  {
    table: "library_editorial_coverages",
    column: "reviewed_by",
    onDelete: "restrict",
    note: "Editorial provision-coverage review attribution; retained for provenance when a former member deletes their account.",
  },
  {
    table: "library_source_files",
    column: "created_by",
    onDelete: "restrict",
    note: "Organization-wide library source file upload attribution; retained for provenance when a former member deletes their account.",
  },
  {
    table: "library_works",
    column: "created_by",
    onDelete: "restrict",
    note: "Organization-wide library work authorship attribution; retained for provenance when a former member deletes their account.",
  },
  {
    table: "library_works",
    column: "updated_by",
    onDelete: "restrict",
    note: "Organization-wide library work last-editor attribution; retained for provenance when a former member deletes their account.",
  },
  {
    table: "templates",
    column: "created_by",
    onDelete: "restrict",
    note: "Template authorship attribution. Likely intentional per the historical-attribution pattern, unconfirmed.",
  },
  {
    table: "templates",
    column: "updated_by",
    onDelete: "restrict",
    note: "Template last-editor attribution, kept like its created_by: account deletion soft-deletes the user row, and the library shows a departed editor as no one.",
  },
  {
    table: "usage_events",
    column: "user_id",
    onDelete: "restrict",
    note: "Billing/usage-metering event, needed for invoicing and audit history — comparable to account_deletion_requests. Likely intentional retention, unconfirmed.",
  },
  ...(
    [
      ["action_cost_records", "user_id", "set null"],
      ["agent_skill_comments", "author_id", "set null"],
      ["agent_skill_comments", "resolved_by", "set null"],
      ["agent_skill_draft_files", "updated_by", "set null"],
      ["agent_skill_drafts", "text_updated_by", "set null"],
      ["agent_skill_grants", "created_by", "set null"],
      ["agent_skill_proposals", "author_id", "set null"],
      ["agent_skill_proposals", "reviewer_id", "set null"],
      ["agent_skill_revisions", "created_by", "set null"],
      ["anonymization_allowlist_entries", "created_by", "set null"],
      ["anonymization_blacklist_entries", "created_by", "set null"],
      ["anonymization_blacklist_entries", "updated_by", "set null"],
      ["bilingual_translation_runs", "requested_by", "set null"],
      ["case_law_research_columns", "created_by", "set null"],
      ["cell_metadata", "created_by", "set null"],
      ["dictation_vocabulary_terms", "created_by", "set null"],
      ["cell_metadata", "updated_by", "set null"],
      ["chat_command_receipts", "user_id", "cascade"],
      ["chat_message_revisions", "created_by", "set null"],
      ["chat_message_rewrites", "author_user_id", "set null"],
      ["chat_message_rewrites", "editor_user_id", "set null"],
      ["chat_messages", "user_id", "cascade"],
      ["chat_queue_holds", "user_id", "cascade"],
      ["chat_queued_messages", "user_id", "cascade"],
      ["chat_secrets", "user_id", "cascade"],
      ["chat_thread_reader_states", "user_id", "cascade"],
      ["chat_thread_shares", "invited_by_user_id", "cascade"],
      ["chat_thread_shares", "user_id", "cascade"],
      ["chat_turns", "user_id", "cascade"],
      ["conflict_checks", "decided_by", "set null"],
      ["conflict_checks", "run_by", "set null"],
      ["contact_extraction_uploads", "user_id", "cascade"],
      ["contact_import_requests", "user_id", "cascade"],
      ["desktop_time_entry_batches", "user_id", "cascade"],
      ["document_processing_runs", "requested_by", "set null"],
      ["document_review_finding_decisions", "actor_id", "set null"],
      ["document_review_findings", "applied_by", "set null"],
      ["document_review_findings", "decided_by", "set null"],
      ["document_review_runs", "requested_by", "set null"],
      ["document_translation_runs", "requested_by", "set null"],
      ["docx_suggestions", "resolved_by_user_id", "set null"],
      ["entities", "created_by", "set null"],
      ["entities", "last_edited_by", "set null"],
      ["entity_views", "user_id", "cascade"],
      ["expenses", "user_id", "set null"],
      ["extraction_runs", "requested_by", "set null"],
      ["feature_enrolments", "user_id", "cascade"],
      ["flow_definitions", "created_by_user_id", "set null"],
      ["folio_collab_contributions", "user_id", "cascade"],
      ["infosoud_tracked_cases", "created_by", "set null"],
      ["invoice_sends", "sent_by_user_id", "set null"],
      ["legal_list_claim_review_events", "actor_id", "set null"],
      ["legal_list_fact_details", "updated_by", "set null"],
      ["legal_list_generation_runs", "requested_by", "set null"],
      ["comment_mentions", "user_id", "cascade"],
      ["document_comment_mentions", "user_id", "cascade"],
      ["document_comment_mentions", "author_id", "set null"],
      ["comments", "author_id", "set null"],
      ["legal_list_item_comments", "author_id", "set null"],
      ["legal_list_item_reviews", "reviewer_id", "set null"],
      ["legal_list_item_source_decisions", "actor_id", "set null"],
      ["legal_list_item_sources", "created_by", "set null"],
      ["legal_list_item_sources", "verified_by", "set null"],
      ["legal_list_items", "added_by", "set null"],
      ["legal_list_source_documents", "updated_by", "set null"],
      ["legal_list_verification_read_receipts", "user_id", "cascade"],
      ["legal_list_verification_runs", "requested_by", "set null"],
      ["legal_lists", "created_by", "set null"],
      ["matter_deadlines", "decided_by_user_id", "set null"],
      ["matter_deadlines", "proposed_by_user_id", "set null"],
      ["matter_inbound_addresses", "created_by", "set null"],
      ["matter_inbound_addresses", "revoked_by", "set null"],
      ["notification_mutes", "user_id", "cascade"],
      ["notifications", "user_id", "cascade"],
      ["oauth_grant_revocations", "user_id", "cascade"],
      ["organization_groups", "created_by", "set null"],
      ["organization_group_members", "added_by", "set null"],
      ["clause_versions", "body_updated_by", "set null"],
      ["clauses", "body_updated_by", "set null"],
      ["organization_data_exports", "requested_by", "set null"],
      [
        "organization_professional_use_acceptances",
        "accepted_by_user_id",
        "set null",
      ],
      ["organization_creation_requests", "user_id", "cascade"],
      ["playbook_definitions", "approved_by", "set null"],
      ["playbook_definitions", "updated_by", "set null"],
      ["recording_transcription_runs", "requested_by", "set null"],
      ["report_exports", "requested_by", "set null"],
      ["request_idempotency_receipts", "user_id", "cascade"],
      ["sanctions_contact_matches", "reviewed_by", "set null"],
      ["sharepoint_file_links", "created_by", "set null"],
      ["sharepoint_file_links", "sync_user_id", "set null"],
      ["sharepoint_push_attempts", "actor_user_id", "set null"],
      ["sharepoint_sync_conflicts", "user_id", "set null"],
      ["sharepoint_write_runs", "requested_by", "set null"],
      ["signal_events", "actor_user_id", "set null"],
      ["signals", "assignee_user_id", "set null"],
      ["signals", "created_by_user_id", "set null"],
      ["template_chat_threads", "user_id", "cascade"],
      ["template_persistence_requests", "user_id", "cascade"],
      ["time_entries", "approver_user_id", "set null"],
      ["time_entries", "user_id", "set null"],
      ["time_entry_suggestions", "user_id", "cascade"],
      ["time_entry_timer_states", "user_id", "cascade"],
      ["time_timer_confirmations", "user_id", "cascade"],
      ["usage_allocations", "allocated_by_user_id", "set null"],
      ["usage_lane_counters", "user_id", "cascade"],
      ["usage_seat_assignments", "assigned_by_user_id", "set null"],
      ["waiting_extraction_starts", "requested_by", "cascade"],
      ["work_obligation_events", "actor_user_id", "set null"],
    ] as const
  ).map(([table, column, onDelete]) => ({
    table,
    column,
    onDelete,
    note: "Account deletion soft-retains the user row, so this foreign-key action never runs. Its deletion, indirect cascade, or historical-retention disposition requires a separate verified decision.",
  })),
];

const gapKey = (table: string, column: string) => `${table}.${column}`;

// `is()` is drizzle-orm's own runtime type guard (checks the entity-kind
// tag drizzle stamps on table instances), so this narrows `unknown` to
// `PgTable` without an unsafe type assertion.
const isPgTable = (value: unknown): value is PgTable => is(value, PgTable);

const allSchemaExports: Record<string, unknown> = {
  ...agentAuthSchema,
  ...authSchema,
  ...schema,
};

const userTableName = getTableConfig(authSchema.user).name;

test("chat repair metadata cascades with the organization and has no account ownership", () => {
  const { foreignKeys } = getTableConfig(schema.chatContentV3BackfillReceipts);
  expect(
    foreignKeys.map((key) => ({
      table: getTableConfig(key.reference().foreignTable).name,
      columns: key.reference().columns.map((column) => column.name),
      onDelete: key.onDelete,
    })),
  ).toEqual([
    {
      table: "organization",
      columns: ["organization_id"],
      onDelete: "cascade",
    },
  ]);
});

/**
 * Names of every Better Auth (`auth-schema.ts`) table. Account deletion
 * soft-deletes the `user` row (anonymize + `deletedAt`) and never hard-deletes
 * it, so a `cascade`/`set null` FK to `user` on an auth table never fires — its
 * rows (sessions, tokens, encrypted 2FA secrets) would silently outlive the
 * account. Auth tables must therefore be purged by an explicit deletion step,
 * not left to the database. Non-auth tables can still rely on DB cascade when
 * their cleanup hangs off a parent row that is actually hard-deleted.
 */
const authSchemaTableNames = new Set(
  Object.values(authSchema as Record<string, unknown>)
    .filter(isPgTable)
    .map((table) => getTableConfig(table).name),
);

/**
 * Every direct foreign key in the schema whose referenced table is `user`.
 * Enumerated purely from Drizzle table metadata — no DB connection needed.
 */
const findUserForeignKeys = (): UserForeignKey[] => {
  const results: UserForeignKey[] = [];

  for (const value of Object.values(allSchemaExports)) {
    if (!isPgTable(value)) {
      continue;
    }

    const config = getTableConfig(value);
    for (const foreignKey of config.foreignKeys) {
      const reference = foreignKey.reference();
      const referencedTableName = getTableConfig(reference.foreignTable).name;
      if (referencedTableName !== userTableName) {
        continue;
      }

      for (const column of reference.columns) {
        results.push({
          tableName: config.name,
          columnName: column.name,
          onDelete: foreignKey.onDelete,
        });
      }
    }
  }

  return results;
};

type NonFkOwnershipDeclaration =
  (typeof ACCOUNT_DELETION_NON_FK_OWNERSHIP)[number];

const manualOwnershipProblems = (
  declarations: readonly NonFkOwnershipDeclaration[],
): string[] => {
  const problems: string[] = [];
  const tablesWithUserFk = new Set(
    findUserForeignKeys().map((fk) => fk.tableName),
  );
  const manualTables = new Set<PgTable>(ACCOUNT_DELETION_MANUAL_TABLES);
  const declaredTables = new Set<PgTable>();

  for (const { table, userColumn } of declarations) {
    const config = getTableConfig(table);
    if (!manualTables.has(table) || declaredTables.has(table)) {
      problems.push(
        `${config.name}: unexpected or duplicate ownership declaration`,
      );
    }
    declaredTables.add(table);
    const column = config.columns.find((candidate) => candidate === userColumn);
    if (
      !column ||
      column.dataType !== authSchema.user.id.dataType ||
      column.getSQLType() !== authSchema.user.id.getSQLType()
    ) {
      problems.push(
        `${config.name}: ownership column must be a user-id text column on the table`,
      );
    }
  }

  for (const table of ACCOUNT_DELETION_MANUAL_TABLES) {
    const name = getTableConfig(table).name;
    if (tablesWithUserFk.has(name) === declaredTables.has(table)) {
      problems.push(`${name}: expected exactly one user ownership path`);
    }
  }
  return problems;
};

const SENDER_TABLE = String.raw`(?:\w+\.)?correspondenceAllowedSenders\b`;
const SENDER_WRITE = new RegExp(
  String.raw`\.(insert|update)\(\s*${SENDER_TABLE}\s*\)[^;]*`,
  "gu",
);
/** The table under another name, where the writes below would not be seen. */
const SENDER_RENAMED = new RegExp(
  String.raw`\bcorrespondenceAllowedSenders\s+as\s|[=:]\s*${SENDER_TABLE}\s*[;,}]|\balias\(\s*${SENDER_TABLE}`,
  "u",
);
const SENDER_SQL_WRITE = new RegExp(
  String.raw`\b(?:INSERT\s+INTO|UPDATE(?:\s+ONLY)?|MERGE\s+INTO)\s+(?:\$\{\s*${SENDER_TABLE}|(?:"?public"?\.)?"?correspondence_allowed_senders\b)`,
  "iu",
);

/**
 * What each write of an allowed sender stores: a shared mailbox, or anything
 * that may be a person's own address. A write whose values cannot be read
 * here counts as personal.
 */
const senderWrites = (source: string): string[] => [
  ...[...source.matchAll(SENDER_WRITE)].flatMap(([statement, verb]) => {
    const mayBePersonal =
      /\bownerUserId\b|verified_alias|\.\.\.|\.(?:set|values)\((?!\s*\{)/u.test(
        statement,
      );
    if (verb === "update") {
      // `table.kind` in a condition reads; a key that is set has no dot.
      return mayBePersonal || /(?<!\.)\bkind\b/u.test(statement)
        ? ["personal"]
        : [];
    }
    return !mayBePersonal && /\bkind:\s*"shared_mailbox"/u.test(statement)
      ? ["shared_mailbox"]
      : ["personal"];
  }),
  ...(SENDER_RENAMED.test(source) ? ["renamed"] : []),
  ...(SENDER_SQL_WRITE.test(source) ? ["sql"] : []),
];

describe("account deletion FK coverage", () => {
  test("enumeration finds at least the known user-referencing tables", () => {
    // Sanity check for the enumeration itself: if this ever finds zero FKs,
    // the schema walk below is broken (e.g. a schema barrel changed shape)
    // and every other assertion in this file would pass vacuously.
    const userForeignKeys = findUserForeignKeys();
    expect(userForeignKeys.length).toBeGreaterThan(30);
    expect(
      userForeignKeys.some(
        (fk) => fk.tableName === "session" && fk.columnName === "user_id",
      ),
    ).toBe(true);
  });

  test("library uses are erased by a step and their counts name no person", () => {
    // The uses keep a person only to count distinct people and to erase
    // them with the account; the user row is retained, so the cascade on
    // the FK never fires and the erasure step must list the table. The
    // counts are what the library reads: no column there may lead back to
    // a person.
    const manualTableNames = new Set(
      ACCOUNT_DELETION_MANUAL_TABLES.map((table) => getTableConfig(table).name),
    );
    const usageForeignKeys = findUserForeignKeys().filter((fk) =>
      fk.tableName.startsWith("library_usage_"),
    );
    expect(usageForeignKeys).toEqual([
      {
        tableName: "library_usage_events",
        columnName: "user_id",
        onDelete: "cascade",
      },
    ]);
    expect(manualTableNames.has("library_usage_events")).toBe(true);
    expect(
      getTableConfig(schema.libraryUsageItems).columns.map(
        (column) => column.name,
      ),
    ).not.toContain("user_id");
  });

  test("retained historical attribution columns remain in the schema outside account cleanup", () => {
    const tables = Object.values(allSchemaExports).filter(isPgTable);
    const manualTables = new Set<PgTable>(ACCOUNT_DELETION_MANUAL_TABLES);
    const userForeignKeys = findUserForeignKeys();
    const keys = new Set<string>();
    for (const { column, reason } of RETAINED_USER_ATTRIBUTION_COLUMNS) {
      const table = getColumnTable(column);
      if (!isPgTable(table)) {
        panic("Retained attribution must belong to a PostgreSQL table");
      }
      const config = getTableConfig(table);
      const key = gapKey(config.name, column.name);
      expect(keys.has(key)).toBe(false);
      keys.add(key);
      expect(tables).toContain(table);
      expect(config.columns).toContain(column);
      expect(column.dataType).toBe(authSchema.user.id.dataType);
      expect(column.getSQLType()).toBe(authSchema.user.id.getSQLType());
      expect(reason.length).toBeGreaterThan(0);
      // A cleanup step deleting or reassigning rows on this table would erase attribution.
      expect(manualTables.has(table)).toBe(false);
      expect(
        userForeignKeys.some(
          (foreignKey) =>
            foreignKey.tableName === config.name &&
            foreignKey.columnName === column.name,
        ),
      ).toBe(false);
    }
  });

  test("kept copies follow private drafts through account cleanup", () => {
    expect(ACCOUNT_DELETION_MANUAL_TABLES).toContain(
      schema.unsavedDocumentCopies,
    );
    expect(findUserForeignKeys()).toContainEqual({
      tableName: "unsaved_document_copies",
      columnName: "created_by",
      onDelete: "cascade",
    });
  });

  test("every direct FK to the soft-retained user table is handled or tracked", () => {
    const userForeignKeys = findUserForeignKeys();
    const manualTableNames = new Set(
      ACCOUNT_DELETION_MANUAL_TABLES.map((table) => getTableConfig(table).name),
    );
    const knownGapKeys = new Set(
      ACCOUNT_DELETION_KNOWN_GAPS.map((gap) => gapKey(gap.table, gap.column)),
    );

    const uncovered = userForeignKeys.filter((fk) => {
      if (manualTableNames.has(fk.tableName)) {
        return false;
      }
      return !knownGapKeys.has(gapKey(fk.tableName, fk.columnName));
    });

    if (uncovered.length === 0) {
      return;
    }

    const details = uncovered
      .map(
        (fk) =>
          `  - table "${fk.tableName}" references user via FK column "${fk.columnName}" with onDelete: ${
            fk.onDelete ? `"${fk.onDelete}"` : "no action"
          }`,
      )
      .join("\n");

    throw new Error(
      `Found ${uncovered.length} table(s) with an unhandled foreign key to the user table:\n${details}\n\n` +
        "For each: add a deletion step in apps/api/src/lib/account-deletion-steps.ts " +
        "(call it from verifyAndDeleteUser in apps/api/src/lib/delete-account.ts), and list the " +
        "table in that step's `*_TABLES` constant so it is picked up by ACCOUNT_DELETION_MANUAL_TABLES. " +
        "A cascade or set-null action on the FK does not count because account deletion soft-retains the user row. " +
        "If the reference should be permanently retained (e.g. an audit or " +
        "billing record), add it to ACCOUNT_DELETION_KNOWN_GAPS in account-deletion-coverage.test.ts with a " +
        "documented reason instead of leaving it unhandled.",
    );
  });

  test("auth-schema tables with a user FK are purged by an explicit step, not left to a cascade that never fires", () => {
    // The user row is soft-deleted, so an auth table's `onDelete: cascade`
    // never runs. Every auth-schema table that references `user` must appear
    // in a deletion step (ACCOUNT_DELETION_MANUAL_TABLES). This is the guard
    // that would have caught `two_factor` shipping without cleanup.
    const manualTableNames = new Set(
      ACCOUNT_DELETION_MANUAL_TABLES.map((table) => getTableConfig(table).name),
    );
    const authTablesReferencingUser = new Set(
      findUserForeignKeys()
        .map((fk) => fk.tableName)
        .filter((tableName) => authSchemaTableNames.has(tableName)),
    );

    // Sanity: the encrypted 2FA secret table must be one of them.
    expect(authTablesReferencingUser.has("two_factor")).toBe(true);

    const unpurged = [...authTablesReferencingUser].filter(
      (tableName) => !manualTableNames.has(tableName),
    );
    expect(unpurged).toEqual([]);
  });

  test("a step's table with several references to a person says what happens to each", () => {
    const manualTableNames = new Set(
      ACCOUNT_DELETION_MANUAL_TABLES.map((table) => getTableConfig(table).name),
    );
    const byTable = Map.groupBy(
      findUserForeignKeys().filter((fk) => manualTableNames.has(fk.tableName)),
      (fk) => fk.tableName,
    );
    const several = [...byTable.values()]
      .filter((keys) => keys.length > 1)
      .flat()
      .map((fk) => gapKey(fk.tableName, fk.columnName));
    // A new column: say there what the deletion does with it, and seed it in
    // `account-deletion-person-columns.postgres.test.ts`.
    expect(
      ACCOUNT_DELETION_PERSON_COLUMNS.map(({ column }) =>
        gapKey(getTableConfig(getColumnTable(column)).name, column.name),
      ).toSorted(),
    ).toEqual(several.toSorted());
  });

  test("no product code creates a personal sender address", async () => {
    const root = nodePath.join(import.meta.dir, "..");
    const writers: string[] = [];
    for (const file of new Bun.Glob("**/*.ts").scanSync(root)) {
      if (/^tests\/|\.test\.ts$/u.test(file)) {
        continue;
      }
      const source = await Bun.file(nodePath.join(root, file)).text();
      writers.push(...senderWrites(source).map((kind) => `${file}: ${kind}`));
    }
    expect(writers.toSorted()).toEqual([
      "handlers/organization-settings/correspondence/allowed-senders/create.ts: shared_mailbox",
    ]);
  });

  test.each([
    [
      'tx.insert(correspondenceAllowedSenders).values({ address, kind: "shared_mailbox" });',
      ["shared_mailbox"],
    ],
    [
      'tx.insert(correspondenceAllowedSenders).values({ kind: "verified_alias", ownerUserId });',
      ["personal"],
    ],
    ["tx.insert(correspondenceAllowedSenders).values(rows);", ["personal"]],
    [
      "tx.update(correspondenceAllowedSenders).set({ ownerUserId });",
      ["personal"],
    ],
    [
      'tx.update(correspondenceAllowedSenders).set({ revokedAt }).where(eq(correspondenceAllowedSenders.kind, "shared_mailbox"));',
      [],
    ],
    [
      'tx.insert(correspondenceAllowedSenders).values({ kind: "shared_mailbox", ...input });',
      ["personal"],
    ],
    [
      "tx.update(schema.correspondenceAllowedSenders).set({ ...patch });",
      ["personal"],
    ],
    ["tx.update(correspondenceAllowedSenders).set({ kind });", ["personal"]],
    [
      'import { correspondenceAllowedSenders as senders } from "@/api/db/schema";',
      ["renamed"],
    ],
    ["const senders = correspondenceAllowedSenders;", ["renamed"]],
    [
      "sql`INSERT INTO correspondence_allowed_senders (id) VALUES (1)`",
      ["sql"],
    ],
    [
      'sql`UPDATE ONLY "public"."correspondence_allowed_senders" SET kind = 1`',
      ["sql"],
    ],
    [
      `sql\`INSERT INTO \${correspondenceAllowedSenders} (id) VALUES (1)\``,
      ["sql"],
    ],
  ])("the sender address census reads %s", (source, kinds) => {
    expect(senderWrites(source)).toEqual(kinds);
  });

  test("every manual table has exactly one declared user ownership path, and every declaration is needed", () => {
    expect(manualOwnershipProblems(ACCOUNT_DELETION_NON_FK_OWNERSHIP)).toEqual(
      [],
    );
    for (const declaration of ACCOUNT_DELETION_NON_FK_OWNERSHIP) {
      const remaining = ACCOUNT_DELETION_NON_FK_OWNERSHIP.filter(
        (entry) => entry !== declaration,
      );
      expect(manualOwnershipProblems(remaining)).toEqual([
        `${getTableConfig(declaration.table).name}: expected exactly one user ownership path`,
      ]);
    }
  });

  test("ACCOUNT_DELETION_KNOWN_GAPS only lists FKs that are still actually uncovered", () => {
    const userForeignKeys = findUserForeignKeys();
    const manualTableNames = new Set(
      ACCOUNT_DELETION_MANUAL_TABLES.map((table) => getTableConfig(table).name),
    );

    const staleGaps = ACCOUNT_DELETION_KNOWN_GAPS.filter((gap) => {
      const stillUncovered = userForeignKeys.some(
        (fk) =>
          fk.tableName === gap.table &&
          fk.columnName === gap.column &&
          fk.onDelete === gap.onDelete &&
          !manualTableNames.has(fk.tableName),
      );
      return !stillUncovered;
    });

    if (staleGaps.length === 0) {
      return;
    }

    const names = staleGaps
      .map((gap) => gapKey(gap.table, gap.column))
      .join(", ");
    throw new Error(
      `ACCOUNT_DELETION_KNOWN_GAPS lists FK(s) [${names}] that are no longer uncovered gaps ` +
        "(a manual step handles the table, or the FK no longer " +
        "exists). Remove the stale entry from ACCOUNT_DELETION_KNOWN_GAPS in " +
        "account-deletion-coverage.test.ts.",
    );
  });

  test("every exported deletion step is awaited by verifyAndDeleteUser", async () => {
    // The table constants above prove a step exists; this proves the account
    // deletion transaction actually runs it.
    // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- an older check, still to be replaced by deleting an account that owns a row in every table a step clears
    const stepsSource = await Bun.file(
      nodePath.join(import.meta.dir, "account-deletion-steps.ts"),
    ).text();
    // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- an older check, still to be replaced by deleting an account that owns a row in every table a step clears
    const deleteAccountSource = await Bun.file(
      nodePath.join(import.meta.dir, "delete-account.ts"),
    ).text();
    const callerStart = deleteAccountSource.indexOf(
      "export const verifyAndDeleteUser",
    );
    expect(callerStart).toBeGreaterThanOrEqual(0);
    const callerEnd = deleteAccountSource.indexOf("\nconst ", callerStart);
    const callerBody = deleteAccountSource.slice(
      callerStart,
      callerEnd === -1 ? undefined : callerEnd,
    );
    // These run steps of their own, which the later sweep runs as well.
    const compoundBodies = [
      "deleteHoldGovernedContent",
      "resetFolioCollabUserState",
    ].map((name) => {
      expect(callerBody).toContain(`await ${name}(`);
      const start = stepsSource.indexOf(`export const ${name}`);
      expect(start).toBeGreaterThanOrEqual(0);
      return stepsSource.slice(start, stepsSource.indexOf("\n};", start));
    });
    const awaitedNames = new Set(
      [
        ...[callerBody, ...compoundBodies]
          .join("\n")
          .matchAll(/\bawait (\w+)\(/gu),
      ].map((match) => match[1]),
    );

    const stepNames = [
      ...stepsSource.matchAll(/^export const (\w+) = async\b/gmu),
    ].map((match) => match[1]);
    expect(stepNames).toContain("deletePersonalAiMemories");

    // Read-only: what the account screen shows before the deletion runs.
    const helpers = new Set(["readTaskHandOver"]);
    expect(stepNames).toEqual(expect.arrayContaining([...helpers]));

    const uncalled = stepNames.filter(
      (name) =>
        name !== undefined && !helpers.has(name) && !awaitedNames.has(name),
    );
    expect(uncalled).toEqual([]);
  });
});
