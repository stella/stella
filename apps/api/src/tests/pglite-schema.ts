import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { panic } from "better-result";
import { type SQL, sql } from "drizzle-orm";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import nodePath from "node:path";

import { ASCII_FOLD_TABLE } from "@stll/text-normalize";

import { WORKSPACE_ACCESS_VIEW_NAME } from "@/api/db/rls";
import { FLOW_TRANSITION_SPECS_V1 } from "@/api/lib/db/flow-run-transition-spec";
import { transitionTriggerSql } from "@/api/lib/db/transition-sql";

import { parseMigrationStatements } from "../../../../scripts/migration-statements";
import { readDecisionDocketFilingYearMigration } from "./decision-docket-filing-year-migration";
import {
  findingDecisionHistoryMigrationPath,
  findingDecisionHistoryMigrations,
} from "./finding-decision-history-migrations";

const DRIZZLE_DIR = nodePath.resolve(import.meta.dir, "../../drizzle");
const WORKSPACE_AUTHORIZATION_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20260710173000_scalable_workspace_authorization",
  "migration.sql",
);
const CLIENT_INVOICES_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261026220000_client_invoices",
  "migration.sql",
);
const BILLING_ACTIVITY_HOUR_CAP_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261029076000_billing_activity_rates_hour_caps",
  "migration.sql",
);
const MATTER_ACCESS_RULE_FUNCTION_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261015090000_matter_access_rule_function",
  "migration.sql",
);
const MATTER_VISIBILITY_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261124200000_matter_visibility",
  "migration.sql",
);
const MATTER_ACCESS_FROM_ASSIGNMENTS_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261227213000_matter_access_from_assignments",
  "migration.sql",
);
const CHAT_THREAD_TURN_WORKSPACE_CASCADE_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20260803120000_chat_thread_turn_workspace_cascade",
  "migration.sql",
);
const CHAT_TURN_RUN_OWNERSHIP_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261003121500_chat_turn_run_ownership",
  "migration.sql",
);
const SCHEDULER_OPERATOR_PAUSES_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261003123100_scheduler_operator_pauses",
  "migration.sql",
);
const SCHEDULER_PAUSE_BOUND_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261022120000_scheduler_pause_bound",
  "migration.sql",
);
const SKILL_WRITE_TIMESTAMPS_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261217121611_skill_write_timestamps",
  "migration.sql",
);
const AGENT_SKILL_REVISIONS_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20260827080000_agent_skill_revisions",
  "migration.sql",
);
const SKILL_BUILDS_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261222070624_skill_builds",
  "migration.sql",
);
const AGENT_SKILL_CITATIONS_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261217121621_agent_skill_citations",
  "migration.sql",
);
const AGENT_SKILL_ANCHOR_LOCK_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20260925230100_agent_skill_anchor_lock",
  "migration.sql",
);
const AGENT_SKILL_PACKAGE_SIZE_GUARD_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261120070000_agent_skill_package_size_guard",
  "migration.sql",
);
const AGENT_SKILL_ORIGINAL_CLEANUP_TRIGGERS_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261120070200_agent_skill_original_cleanup_triggers",
  "migration.sql",
);
const SYNTHETIC_SESSION_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261019070000_monitoring_session",
  "migration.sql",
);
const CONFLICT_CHECKS_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261112043800_conflict_checks",
  "migration.sql",
);
const STORED_KEYS_ORGANIZATION_SCOPE_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261020000100_stored_keys_organization_scope",
  "migration.sql",
);
const CHAT_TURN_ORDINALS_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261114200000_chat_turn_ordinals",
  "migration.sql",
);
const CASE_LAW_DECISION_SOURCE_REDISTRIBUTION_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261201031600_case_law_decision_source_redistribution",
  "migration.sql",
);
const SEARCH_HISTORY_COUNTRY_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261111230200_search_history_country_expand",
  "migration.sql",
);
const STATUTE_CITATION_COUNTS_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20260911150000_statute_citation_counts",
  "migration.sql",
);
const LEGISLATION_PAYLOAD_REVISION_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20260926150000_legislation_payload_revision",
  "migration.sql",
);
const LEGISLATION_PAYLOAD_REVISION_CLASSIFICATION_MIGRATION_PATH =
  nodePath.join(
    DRIZZLE_DIR,
    "20261003122200_legislation_payload_revision_classification",
    "migration.sql",
  );
const LEGISLATION_EXPRESSION_IDENTITY_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261003120000_legislation_expression_identity",
  "migration.sql",
);
const PROVISION_EXTRACTION_STATE_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20260926160000_case_law_provision_extraction_state",
  "migration.sql",
);
const PROVISION_BACKFILL_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20260926170000_case_law_provision_backfill",
  "migration.sql",
);
const PROVISION_READ_STATUS_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20260927090000_case_law_provision_read_status",
  "migration.sql",
);
const PROVISION_READER_GRANTS_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261003120300_case_law_provision_reader_grants",
  "migration.sql",
);
const PROVISION_SCOPE_TRANSITION_KEYSET_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20260929180100_case_law_provision_scope_transition_keyset",
  "migration.sql",
);
const PROVISION_PENDING_SINCE_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261010110000_case_law_provision_pending_since",
  "migration.sql",
);
const PROVISION_REDACTION_RETIREMENT_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261027160600_case_law_redaction_retirement",
  "migration.sql",
);
const PROVISION_REVISION_ADVANCE_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261211180000_case_law_provision_revision_advance",
  "migration.sql",
);
const CASE_LAW_OBSERVATION_FENCE_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20260731190000_case_law_observation_legacy_fence",
  "migration.sql",
);
const CORPUS_PROJECTION_REVISION_MIGRATION_PATHS = [
  nodePath.join(
    DRIZZLE_DIR,
    "20260826004100_corpus_projection_revision_fence",
    "migration.sql",
  ),
  nodePath.join(
    DRIZZLE_DIR,
    "20260901060000_concurrent_corpus_projection_revision_fence",
    "migration.sql",
  ),
  nodePath.join(
    DRIZZLE_DIR,
    "20261107183000_corpus_projection_revision_settled",
    "migration.sql",
  ),
  nodePath.join(
    DRIZZLE_DIR,
    "20261129150000_corpus_projection_state_insert_order",
    "migration.sql",
  ),
] as const;

type PgliteSchemaDb = {
  execute: (query: SQL) => Promise<unknown>;
};

export const installPgliteFlowTransitions = async (db: PgliteSchemaDb) => {
  for (const spec of FLOW_TRANSITION_SPECS_V1) {
    for (const statement of transitionTriggerSql(spec).split(
      "--> statement-breakpoint",
    )) {
      if (statement.trim()) {
        await db.execute(sql.raw(statement));
      }
    }
  }
};

/** Install the same stale-import fence that protects the PostgreSQL history writer. */
export const installPgliteSearchHistoryClearFence = async (
  db: PgliteSchemaDb,
) => {
  for (const statement of readMigrationStatements(
    SEARCH_HISTORY_COUNTRY_MIGRATION_PATH,
  )) {
    const source = executableSql(statement);
    if (
      source.startsWith(
        "CREATE FUNCTION public.search_history_entries_clear_cutoff_fence",
      ) ||
      source.startsWith("CREATE TRIGGER search_history_entries_clear_cutoff_")
    ) {
      await db.execute(sql.raw(statement));
    }
  }
};

/** Install the trigger that gives every inserted chat turn its position. */
export const installPgliteChatTurnOrdinal = async (db: PgliteSchemaDb) => {
  for (const statement of readMigrationStatements(
    CHAT_TURN_ORDINALS_MIGRATION_PATH,
  )) {
    const source = executableSql(statement);
    if (
      source.startsWith("CREATE FUNCTION public.assign_chat_turn_ordinal") ||
      source.startsWith("CREATE TRIGGER chat_turns_assign_ordinal")
    ) {
      await db.execute(sql.raw(statement));
    }
  }
};

const CASE_LAW_SOURCE_REDISTRIBUTION_STATEMENT_PREFIXES = [
  "CREATE FUNCTION public.derive_case_law_decision_source_redistribution",
  "REVOKE ALL ON FUNCTION public.derive_case_law_decision_source_redistribution",
  "CREATE TRIGGER case_law_decisions_source_redistribution",
  "CREATE FUNCTION public.advance_case_law_source_redistribution_epoch",
  "REVOKE ALL ON FUNCTION public.advance_case_law_source_redistribution_epoch",
  "CREATE TRIGGER case_law_sources_redistribution_epoch",
] as const;

/** Install the triggers that keep a decision's mirrored source policy and its source's epochs. */
export const installPgliteCaseLawSourceRedistribution = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    CASE_LAW_DECISION_SOURCE_REDISTRIBUTION_MIGRATION_PATH,
  ).filter((statement) =>
    CASE_LAW_SOURCE_REDISTRIBUTION_STATEMENT_PREFIXES.some((prefix) =>
      executableSql(statement).startsWith(prefix),
    ),
  );
  if (
    statements.length !==
    CASE_LAW_SOURCE_REDISTRIBUTION_STATEMENT_PREFIXES.length
  ) {
    panic("Expected the source redistribution functions and triggers");
  }
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

export const createSchemaPglite = async () =>
  await PGlite.create({ extensions: { pg_trgm } });

const readMigrationStatements = (migrationPath: string): string[] =>
  readFileSync(migrationPath, "utf-8")
    .split("--> statement-breakpoint")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

const executableSql = (statement: string): string =>
  statement.replace(/^[ \t]*--[^\n]*/gmu, "").trim();

export const installPgliteCaseLawVisibilityRevisionFence = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261211125943_case_law_visibility_revision_fence",
      "migration.sql",
    ),
  ).filter((statement) => !executableSql(statement).startsWith("SET "));
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

/**
 * PGlite ships no `unaccent`, so the production `legislation_title_fold`
 * (migration 20260901130000) and `search_fold` (migration 20261026210000)
 * cannot be installed verbatim. This double is generated from the fold table
 * the unaccent parity test pins against the real extension: NFD plus
 * combining-mark removal for everything Unicode can decompose, then the
 * table's rules for the letters it cannot (`ł`, `ß`, `ø`). It approximates
 * the extension for Latin text only; the Postgres suites hold the real one.
 */
const asciiFoldPgliteExpression = (): string => {
  const entries = Object.entries(ASCII_FOLD_TABLE);
  const singles = entries.filter(([, folded]) => folded.length === 1);
  const multis = entries.filter(([, folded]) => folded.length !== 1);
  const quote = (value: string): string => `$fold$${value}$fold$`;
  let expression =
    "regexp_replace(normalize($1, NFD), '[\\u0300-\\u036f]', '', 'g')";
  expression = `translate(${expression}, ${quote(singles.map(([from]) => from).join(""))}, ${quote(singles.map(([, to]) => to).join(""))})`;
  for (const [from, to] of multis) {
    expression = `replace(${expression}, ${quote(from)}, ${quote(to)})`;
  }
  return expression;
};

const FOLD_FUNCTIONS = ["legislation_title_fold", "search_fold"] as const;

const foldFunctionPgliteSql = (name: (typeof FOLD_FUNCTIONS)[number]): string =>
  `CREATE OR REPLACE FUNCTION ${name}(input text)
RETURNS text
LANGUAGE sql
IMMUTABLE
STRICT
PARALLEL SAFE
AS $body$
  SELECT lower(${asciiFoldPgliteExpression()})
$body$`;

/**
 * The same fold stands in for the `unaccent` extension itself, so search
 * queries (`to_tsquery('simple', unaccent(...))`) run under PGlite.
 */
const unaccentPgliteSql = (): string =>
  `CREATE OR REPLACE FUNCTION unaccent(text)
RETURNS text
LANGUAGE sql
IMMUTABLE
STRICT
PARALLEL SAFE
AS $body$
  SELECT ${asciiFoldPgliteExpression()}
$body$`;

const latestMigrationStatementContaining = (fragment: string): string => {
  const statements = readdirSync(DRIZZLE_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .toSorted()
    .flatMap((dirName) => {
      const migrationPath = nodePath.join(
        DRIZZLE_DIR,
        dirName,
        "migration.sql",
      );
      return readMigrationStatements(migrationPath).filter((part) =>
        part.includes(fragment),
      );
    });

  const statement = statements.at(-1);

  if (!statement) {
    panic(`Migration statement not found: ${fragment}`);
  }

  return statement;
};

const arabicNormalizeFunctionSql = (): string =>
  latestMigrationStatementContaining(
    "CREATE OR REPLACE FUNCTION arabic_normalize",
  );

// Plain jsonb operators, so the production function installs verbatim.
const fieldFindTextFunctionSql = (): string =>
  latestMigrationStatementContaining(
    "CREATE OR REPLACE FUNCTION field_find_text",
  );

const READER_ANNOTATION_MATTER_ROW_FUNCTIONS = [
  "legal_reader_annotation_claim_visible",
  "legal_reader_annotation_claim_held",
  "legal_reader_annotation_document_visible",
  "legal_reader_annotation_document_held",
] as const;

export const installPgliteSchemaPrerequisites = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  await db.execute(sql.raw("CREATE EXTENSION IF NOT EXISTS pg_trgm"));
  await db.execute(sql.raw(arabicNormalizeFunctionSql()));
  await db.execute(sql.raw(unaccentPgliteSql()));
  for (const name of FOLD_FUNCTIONS) {
    await db.execute(sql.raw(foldFunctionPgliteSql(name)));
  }
  await db.execute(sql.raw(fieldFindTextFunctionSql()));
  await db.execute(
    sql.raw(
      latestMigrationStatementContaining(
        "CREATE FUNCTION stella_model_run_day",
      ),
    ),
  );
  // The index that answers whether a seller used a number compares through it.
  await db.execute(
    sql.raw(
      latestMigrationStatementContaining(
        "CREATE FUNCTION public.stella_invoice_number_key(",
      ),
    ),
  );
  const invoiceAccessDefinition =
    readMigrationStatements(CLIENT_INVOICES_MIGRATION_PATH)
      .map(executableSql)
      .find((statement) =>
        statement.startsWith("CREATE FUNCTION public.stella_invoice_access("),
      ) ?? panic("Invoice access migration function is missing");
  // Its signature must exist before schema policies; no data can be read until
  // the migration-owned body replaces this deny-all bootstrap implementation.
  await db.execute(
    sql.raw(
      invoiceAccessDefinition
        .replace(/CREATE FUNCTION/u, "CREATE OR REPLACE FUNCTION")
        .replace(/AS \$\$[\s\S]*\$\$;/u, () => "AS $$ SELECT false $$;"),
    ),
  );
  // The reader-annotation policies call these claim and document checks, so
  // they must exist before the push creates the policies; their bodies name
  // tables the push creates afterwards, so body validation waits for first use.
  await db.execute(sql.raw("SET check_function_bodies = off"));
  await db.execute(
    sql.raw(
      latestMigrationStatementContaining(
        "CREATE FUNCTION agent_skill_has_tier(",
      ),
    ),
  );
  await db.execute(
    sql.raw(
      latestMigrationStatementContaining(
        "CREATE OR REPLACE FUNCTION public.agent_skill_sharing_source(",
      ),
    ),
  );
  for (const name of READER_ANNOTATION_MATTER_ROW_FUNCTIONS) {
    await db.execute(
      sql.raw(
        latestMigrationStatementContaining(
          `CREATE OR REPLACE FUNCTION public.${name}(uuid, uuid, uuid)`,
        ),
      ),
    );
  }
  // The public citation reads ask this definer whether a host is queued; its
  // body reads the queue the push creates afterwards.
  await db.execute(
    sql.raw(
      latestMigrationStatementContaining(
        "CREATE FUNCTION public.case_law_citation_host_queued(",
      ),
    ),
  );
  // An issue asks the first definer which numbers its seller used, a deletion
  // asks the second whether another invoice keeps the number; both read the
  // invoices the push creates afterwards.
  for (const name of [
    "stella_taken_invoice_numbers",
    "stella_invoice_number_on_other",
  ]) {
    await db.execute(
      sql.raw(
        latestMigrationStatementContaining(`CREATE FUNCTION public.${name}(`),
      ),
    );
  }
  await db.execute(sql.raw("RESET check_function_bodies"));
  // Drizzle emits policies that reference this view before its backing tables
  // exist. Install a harmless shape-compatible stub for schema creation; the
  // security test database replaces it after pushSchema finishes.
  await db.execute(
    sql.raw(`
      CREATE OR REPLACE VIEW public.${WORKSPACE_ACCESS_VIEW_NAME}
      AS SELECT
        NULL::uuid AS authorized_workspace_id,
        NULL::text AS workspace_status
      WHERE false
    `),
  );
};

// Split by leading keyword so each pattern stays below the lint's regex
// complexity budget; together they cover PostgreSQL's transaction-control
// statements (single-keyword forms subsume their PREPARED/SAVEPOINT/TO
// variants).
const isTransactionControlStatement = (executable: string): boolean =>
  /^(?:ABORT|BEGIN|COMMIT|END|RELEASE|ROLLBACK|SAVEPOINT)\b/iu.test(
    executable,
  ) ||
  /^(?:PREPARE|START)\s+TRANSACTION\b/iu.test(executable) ||
  /^SET\s+(?:TRANSACTION|SESSION\s+CHARACTERISTICS\s+AS\s+TRANSACTION)\b/iu.test(
    executable,
  );

export const installPgliteWorkspaceAccessObjects = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const migrationPaths = [
    WORKSPACE_AUTHORIZATION_MIGRATION_PATH,
    MATTER_ACCESS_RULE_FUNCTION_MIGRATION_PATH,
    CHAT_THREAD_TURN_WORKSPACE_CASCADE_MIGRATION_PATH,
  ];
  for (const migrationPath of migrationPaths) {
    await installPgliteMigration({ db, migrationPath });
  }
  // The visibility rule, its creation function and stewardship triggers. The
  // push already created the visibility column and its check, so the
  // migration's table changes are left out.
  for (const statement of readMigrationStatements(
    MATTER_VISIBILITY_MIGRATION_PATH,
  )) {
    const executable = executableSql(statement);
    if (executable.length > 0 && !executable.startsWith("ALTER TABLE")) {
      await db.execute(sql.raw(statement));
    }
  }
  await installPgliteMigration({
    db,
    migrationPath: MATTER_ACCESS_FROM_ASSIGNMENTS_MIGRATION_PATH,
  });
};

// Drizzle's schema (and therefore pushSchema) has no construct for trigger
// functions, so 20260827080000_agent_skill_revisions's CREATE FUNCTION /
// CREATE TRIGGER statements never reach the test database through the push
// path that creates its tables, indexes, and RLS policies. Installing the
// full migration file after pushSchema would re-run its CREATE TABLE
// statements against tables pushSchema already created, so this pulls out
// only the trigger-function statements — mirroring how
// arabicNormalizeFunctionSql above extracts one function statement rather
// than replaying its migration.
const AGENT_SKILL_REVISION_TRIGGER_STATEMENT_PREFIXES = [
  "CREATE FUNCTION",
  "CREATE OR REPLACE FUNCTION",
  "REVOKE ALL ON FUNCTION",
  "GRANT EXECUTE ON FUNCTION",
  "CREATE TRIGGER",
] as const;

export const installPgliteAgentSkillRevisionTrigger = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = [
    ...readMigrationStatements(AGENT_SKILL_REVISIONS_MIGRATION_PATH),
    ...readMigrationStatements(AGENT_SKILL_CITATIONS_MIGRATION_PATH),
    ...readMigrationStatements(SKILL_BUILDS_MIGRATION_PATH),
  ].filter((statement) =>
    AGENT_SKILL_REVISION_TRIGGER_STATEMENT_PREFIXES.some((prefix) =>
      executableSql(statement).startsWith(prefix),
    ),
  );
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
  await installPgliteMigration({
    db,
    migrationPath: SKILL_WRITE_TIMESTAMPS_MIGRATION_PATH,
  });
  const grants = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261222023132_agent_skill_grants",
      "migration.sql",
    ),
  ).filter((statement) => {
    const source = executableSql(statement);
    // The policies name it, so it exists before the push creates them.
    if (source.startsWith("CREATE FUNCTION agent_skill_has_tier(")) {
      return false;
    }
    return (
      source.startsWith("GRANT EXECUTE ON FUNCTION") ||
      AGENT_SKILL_REVISION_TRIGGER_STATEMENT_PREFIXES.some((prefix) =>
        source.startsWith(prefix),
      )
    );
  });
  for (const statement of grants) {
    await db.execute(sql.raw(statement));
  }
  for (const prefix of [
    "CREATE OR REPLACE FUNCTION public.agent_skill_capacity(",
    "REVOKE ALL ON FUNCTION public.agent_skill_capacity(",
    "GRANT EXECUTE ON FUNCTION public.agent_skill_capacity(",
    "CREATE OR REPLACE FUNCTION public.agent_skill_admin_reachable(",
    "REVOKE ALL ON FUNCTION public.agent_skill_admin_reachable(",
    "GRANT EXECUTE ON FUNCTION public.agent_skill_admin_reachable(",
    "CREATE OR REPLACE FUNCTION public.seed_agent_skill_grants(",
    "REVOKE ALL ON FUNCTION public.agent_skill_sharing_source(",
    "GRANT EXECUTE ON FUNCTION public.agent_skill_sharing_source(",
  ]) {
    await db.execute(sql.raw(latestMigrationStatementContaining(prefix)));
  }
  // The anchor lock migration holds only its function and grants.
  await installPgliteMigration({
    db,
    migrationPath: AGENT_SKILL_ANCHOR_LOCK_MIGRATION_PATH,
  });
  // So does the package size guard, with its two statement triggers.
  await installPgliteMigration({
    db,
    migrationPath: AGENT_SKILL_PACKAGE_SIZE_GUARD_MIGRATION_PATH,
  });
  // And the original triggers, which replace the size guard to count
  // originals and queue removed originals for erasure.
  await installPgliteMigration({
    db,
    migrationPath: AGENT_SKILL_ORIGINAL_CLEANUP_TRIGGERS_MIGRATION_PATH,
  });
  const drafts = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261223010000_agent_skill_drafts",
      "migration.sql",
    ),
  ).filter((statement) =>
    AGENT_SKILL_REVISION_TRIGGER_STATEMENT_PREFIXES.some((prefix) =>
      executableSql(statement).startsWith(prefix),
    ),
  );
  for (const statement of drafts) {
    await db.execute(sql.raw(statement));
  }
};

/** Install the dedicated principal membership trigger omitted by schema push. */
export const installPgliteSyntheticMembershipTrigger = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    SYNTHETIC_SESSION_MIGRATION_PATH,
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      source.startsWith("CREATE FUNCTION enforce_synthetic_membership") ||
      source.startsWith(
        "REVOKE ALL ON FUNCTION enforce_synthetic_membership",
      ) ||
      source.startsWith("CREATE TRIGGER member_synthetic_organization_check")
    );
  });
  if (statements.length !== 3) {
    panic("Expected the dedicated principal membership function and trigger");
  }
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

/**
 * Install the conflict-check routines omitted by schema push: they read
 * across matter walls and exist only in their migration.
 */
export const installPgliteConflictCheckRoutines = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readFileSync(
    CONFLICT_CHECKS_MIGRATION_PATH,
    "utf-8",
  ).match(
    /CREATE FUNCTION public\.stella_conflict_[a-z_]+\([\s\S]*?\n\$\$;|REVOKE ALL ON FUNCTION public\.stella_conflict_[^;]*;|GRANT EXECUTE ON FUNCTION public\.stella_conflict_[^;]*;/gu,
  );
  if (statements?.length !== 6) {
    panic("Expected the two conflict-check routines and their grants");
  }
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

/** Install the organization-owned user-file key guard omitted by schema push. */
export const installPgliteUserFileOrganizationKeyGuard = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readFileSync(
    STORED_KEYS_ORGANIZATION_SCOPE_MIGRATION_PATH,
    "utf-8",
  ).match(
    /CREATE FUNCTION public\.user_files_enforce_organization_key\(\)[\s\S]*?\n\$\$;|CREATE TRIGGER user_files_organization_key_guard[\s\S]*?;/gu,
  );
  if (statements?.length !== 2) {
    panic("Expected the user-file organization key function and trigger");
  }
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

export const installPgliteAiMemoryActiveUserGuard = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  await installPgliteMigration({
    db,
    migrationPath: nodePath.join(
      DRIZZLE_DIR,
      "20261018050200_ai_memory_active_user_guard",
      "migration.sql",
    ),
  });
};

export const installPgliteWakeMemoryExtractionOnCloudReturn = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  await installPgliteMigration({
    db,
    migrationPath: nodePath.join(
      DRIZZLE_DIR,
      "20261225040811_wake_memory_extraction_on_cloud_return",
      "migration.sql",
    ),
  });
};

/** Install how what a connected service is sent and returned ends, omitted by
 *  schema push. */
export const installPgliteConnectorCallsEnd = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261230095303_chat_connector_calls",
      "migration.sql",
    ),
  ).filter((statement) =>
    /^(?:CREATE FUNCTION|REVOKE ALL ON FUNCTION|CREATE TRIGGER)\s/u.test(
      executableSql(statement),
    ),
  );
  if (statements.length !== 11) {
    panic("Expected four functions, their revokes and three triggers");
  }
  for (const statement of statements) {
    // db-await-in-loop: a trigger needs the function before it.
    await db.execute(sql.raw(statement));
  }
};

const TREE_PARENT_CYCLE_GUARD_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261004003000_tree_parent_cycle_guard",
  "migration.sql",
);
const ENTITY_FEATURE_GATE_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261009112500_entity_feature_row_gates",
  "migration.sql",
);

/** Replay the committed gate migration's transactional setup against pushed schema. */
export const installPgliteEntityFeatureGateMaintenance = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    ENTITY_FEATURE_GATE_MIGRATION_PATH,
  );
  const commitIndex = statements.findIndex((statement) =>
    /^COMMIT\b/iu.test(executableSql(statement)),
  );
  if (commitIndex === -1) {
    panic("Entity feature gate migration has no initial transaction commit");
  }

  for (const statement of statements.slice(0, commitIndex)) {
    const executable = executableSql(statement);
    if (
      executable.length === 0 ||
      /^SET\s+(?:lock_timeout|statement_timeout)\b/iu.test(executable)
    ) {
      continue;
    }
    if (/\bCONCURRENTLY\b/iu.test(executable)) {
      panic("PGlite gate setup must not replay concurrent index statements");
    }
    await db.execute(sql.raw(statement));
  }
  await installPgliteGeneratedEntityFeatureGates(db);
};

/**
 * Replay every gate migration the generator wrote after the first, in order:
 * the routines, triggers and grants of tables gated later. The pushed schema
 * already holds their gate policies, so the migration's own policy replaces
 * the pushed one.
 */
const installPgliteGeneratedEntityFeatureGates = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const migrations = readdirSync(DRIZZLE_DIR)
    .filter((name) => name.endsWith("_entity_feature_gate_registry"))
    .toSorted();
  for (const migration of migrations) {
    for (const statement of readMigrationStatements(
      nodePath.join(DRIZZLE_DIR, migration, "migration.sql"),
    )) {
      const executable = executableSql(statement);
      if (/^SET\s+(?:lock_timeout|statement_timeout)\b/iu.test(executable)) {
        continue;
      }
      const policy =
        /^CREATE POLICY (?<name>"[^"]+") ON (?<table>"public"\."[^"]+")/u.exec(
          executable,
        )?.groups;
      if (policy?.["name"] !== undefined && policy["table"] !== undefined) {
        await db.execute(
          sql.raw(
            `DROP POLICY IF EXISTS ${policy["name"]} ON ${policy["table"]}`,
          ),
        );
      }
      await db.execute(sql.raw(executable));
    }
  }
};

/** Install correspondence lifecycle routines omitted by declarative schema push. */
export const installPgliteCorrespondenceSources = async (
  db: PgliteSchemaDb,
) => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261102071300_data_box_sources",
      "migration.sql",
    ),
  ).filter((statement) =>
    /^(?:CREATE FUNCTION|CREATE TRIGGER|CREATE CONSTRAINT TRIGGER)\b/u.test(
      executableSql(statement),
    ),
  );
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
  const maintenance = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261102071500_correspondence_source_maintenance",
      "migration.sql",
    ),
  );
  // Privilege changes require their existing routines, which schema push omits.
  // Derive prerequisites from the migration and install their latest definitions.
  const restrictedNames = new Set(
    maintenance.flatMap((statement) => {
      const name = /^REVOKE EXECUTE ON FUNCTION public\.([a-z_]+)\(/u
        .exec(executableSql(statement))
        ?.at(1);
      return name ? [name] : [];
    }),
  );
  const definitions = new Map<string, string>();
  for (const migration of readdirSync(DRIZZLE_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .toSorted()) {
    const migrationPath = nodePath.join(
      DRIZZLE_DIR,
      migration,
      "migration.sql",
    );
    for (const { raw: source } of parseMigrationStatements(
      readFileSync(migrationPath, "utf-8"),
    )) {
      const name =
        /^CREATE(?: OR REPLACE)? FUNCTION (?:public\.)?"?([a-z_]+)"?\(/u
          .exec(source)
          ?.at(1);
      if (name && restrictedNames.has(name)) {
        definitions.set(name, source);
      }
    }
  }
  for (const name of restrictedNames) {
    const definition = definitions.get(name);
    if (!definition) {
      panic(`Migration function definition not found: ${name}`);
    }
  }
  for (const definition of definitions.values()) {
    await db.execute(
      sql.raw(
        definition.replace(
          /^CREATE(?: OR REPLACE)? FUNCTION/u,
          "CREATE OR REPLACE FUNCTION",
        ),
      ),
    );
  }
  // Reinstall this routine's policies from its migration so fixtures exercise
  // the shipped policy definitions as well as the private role and functions.
  // Every policy the migration creates replaces the one schema push made.
  for (const statement of maintenance) {
    const policy =
      /^CREATE POLICY (?<name>[a-z_]+) ON (?<table>public\.[a-z_]+)/u.exec(
        executableSql(statement),
      )?.groups;
    if (policy?.["name"] !== undefined && policy["table"] !== undefined) {
      await db.execute(
        sql.raw(
          `DROP POLICY IF EXISTS ${policy["name"]} ON ${policy["table"]}`,
        ),
      );
    }
    await db.execute(sql.raw(statement));
  }
};

/** Install the self-referencing tree triggers omitted by declarative schema push. */
export const installPgliteTreeParentGuards = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  await installPgliteMigration({
    db,
    migrationPath: TREE_PARENT_CYCLE_GUARD_MIGRATION_PATH,
  });
  await db.execute(
    sql.raw(
      `CREATE TRIGGER "library_collections_parent_acyclic"
       AFTER INSERT OR UPDATE OF "parent_id" ON "library_collections"
       FOR EACH ROW EXECUTE FUNCTION "guard_tree_parent"('organization_id', 'advisory', '1279411020', 'library_collections_parent_acyclic');`,
    ),
  );
};

const ORGANIZATION_DELETE_OWNER_GUARD_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261101222534_organization_delete_owner_guard",
  "migration.sql",
);

/** Install the organization delete guard omitted by declarative schema push. */
export const installPgliteOrganizationDeleteOwnerGuard = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  await installPgliteMigration({
    db,
    migrationPath: ORGANIZATION_DELETE_OWNER_GUARD_MIGRATION_PATH,
  });
};

const SSO_OIDC_FOUNDATION_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261120190800_sso_oidc_foundation",
  "migration.sql",
);

/** Install the SSO provider identity guard omitted by declarative schema push. */
export const installPgliteSsoProviderIdentityGuard = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    SSO_OIDC_FOUNDATION_MIGRATION_PATH,
  ).filter((statement) => {
    const executable = executableSql(statement);
    return (
      executable.startsWith('CREATE FUNCTION "guard_sso_provider_identity"') ||
      executable.startsWith('CREATE TRIGGER "sso_provider_identity_guard"')
    );
  });
  if (statements.length !== 2) {
    panic("The SSO migration no longer holds the provider identity guard");
  }
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

/** Install the scheduler pause triggers omitted by declarative schema push. */
export const installPgliteSchedulerJobPauseLog = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    SCHEDULER_OPERATOR_PAUSES_MIGRATION_PATH,
  ).filter((statement) => {
    const executable = executableSql(statement);
    return (
      executable.startsWith("CREATE FUNCTION public.scheduler_job_pause_log") ||
      executable.startsWith("CREATE TRIGGER scheduler_job_pause_log")
    );
  });
  // The 72-hour bound and the recorded start of a pause.
  const bound = readMigrationStatements(
    SCHEDULER_PAUSE_BOUND_MIGRATION_PATH,
  ).filter((statement) => {
    const executable = executableSql(statement);
    return (
      executable.startsWith(
        "CREATE FUNCTION public.scheduler_job_pause_bound",
      ) || executable.startsWith("CREATE TRIGGER scheduler_job_pause_bound")
    );
  });
  for (const statement of [...statements, ...bound]) {
    await db.execute(sql.raw(statement));
  }
};

const PDF_SIGNING_SESSIONS_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20260928101000_pdf_signing_sessions",
  "migration.sql",
);

const CHAT_RUN_LOG_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261003121600_chat_run_log",
  "migration.sql",
);

/** Apply the account audit migration's forced user boundary after schema push. */
export const installPgliteAccountAuditRls = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statement = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261010005100_account_audit_scope",
      "migration.sql",
    ),
  ).find((candidate) =>
    executableSql(candidate).startsWith(
      'ALTER TABLE "account_audit_logs" FORCE ROW LEVEL SECURITY',
    ),
  );
  if (statement === undefined) {
    panic("Account audit FORCE RLS migration statement is missing");
  }
  await db.execute(sql.raw(statement));
};

/** Apply the revision migration's forced boundary, which schema push omits. */
export const installPgliteChatMessageRevisionsRls = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statement = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261009190430_chat_message_revisions",
      "migration.sql",
    ),
  ).find((candidate) =>
    executableSql(candidate).startsWith(
      'ALTER TABLE "chat_message_revisions" FORCE ROW LEVEL SECURITY',
    ),
  );
  if (statement === undefined) {
    panic("Chat message revision FORCE RLS migration statement is missing");
  }
  await db.execute(sql.raw(statement));
};

/** Schema push omits FORCE RLS, so mirror the migration's forced policies. */
export const installPgliteChatRunLogRls = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statement = readMigrationStatements(CHAT_RUN_LOG_MIGRATION_PATH).find(
    (candidate) =>
      executableSql(candidate).startsWith(
        'ALTER TABLE "chat_run_logs" FORCE ROW LEVEL SECURITY',
      ),
  );
  if (statement === undefined) {
    panic("Chat run log FORCE RLS migration statement is missing");
  }
  await db.execute(sql.raw(statement));

  const entriesStatement = readMigrationStatements(
    CHAT_RUN_LOG_MIGRATION_PATH,
  ).find((candidate) =>
    executableSql(candidate).startsWith(
      'ALTER TABLE "chat_run_log_entries" FORCE ROW LEVEL SECURITY',
    ),
  );
  if (entriesStatement === undefined) {
    panic("Chat run log entries FORCE RLS migration statement is missing");
  }
  await db.execute(sql.raw(entriesStatement));
};

/** Apply the committed settings omitted by schema push. */
const READER_ANNOTATION_MATTER_ROW_STATEMENTS = [
  {
    migration: "20261021080000_reader_annotation_verification_claims",
    prefixes: [
      'ALTER TABLE "legal_reader_annotations" FORCE ROW LEVEL SECURITY',
      'CREATE OR REPLACE FUNCTION "legal_reader_annotations_drop_claim_comments"',
      'REVOKE ALL ON FUNCTION "legal_reader_annotations_drop_claim_comments"',
      'CREATE TRIGGER "legal_list_claims_drop_reader_comments"',
    ],
  },
  {
    migration: "20261026120000_reader_annotation_matter_documents",
    prefixes: [
      'CREATE OR REPLACE FUNCTION "legal_reader_annotations_drop_document_marks"',
      'REVOKE ALL ON FUNCTION "legal_reader_annotations_drop_document_marks"',
      'CREATE TRIGGER "entities_drop_reader_annotations"',
    ],
  },
] as const;

// The push creates the matter-note columns and policies; the forced RLS and
// the claim and document cleanup triggers exist only in the migrations.
export const installPgliteReaderAnnotationMatterRows = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  for (const {
    migration,
    prefixes,
  } of READER_ANNOTATION_MATTER_ROW_STATEMENTS) {
    const statements = readMigrationStatements(
      nodePath.join(DRIZZLE_DIR, migration, "migration.sql"),
    );
    for (const prefix of prefixes) {
      const statement = statements.find((candidate) =>
        executableSql(candidate).startsWith(prefix),
      );
      if (statement === undefined) {
        panic(`Reader annotation matter statement is missing: ${prefix}`);
      }
      await db.execute(sql.raw(statement));
    }
  }
};

export const installPgliteReaderAnswerRls = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261010212100_reader_answers",
      "migration.sql",
    ),
  );
  for (const table of [
    "legal_reader_answers",
    "legal_reader_answer_messages",
  ]) {
    const statement = statements.find((candidate) =>
      executableSql(candidate).startsWith(
        `ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY`,
      ),
    );
    if (statement === undefined) {
      panic(`Reader answer FORCE RLS migration statement is missing: ${table}`);
    }
    await db.execute(sql.raw(statement));
  }
};

/** Apply the committed setting omitted by schema push. */
export const installPgliteCitationDoctrineRls = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261014174500_case_law_citation_doctrine",
      "migration.sql",
    ),
  );
  const statement = statements.find((candidate) =>
    executableSql(candidate).startsWith(
      'ALTER TABLE "case_law_citation_doctrine_reviews" FORCE ROW LEVEL SECURITY',
    ),
  );
  if (statement === undefined) {
    panic("Citation doctrine FORCE RLS migration statement is missing");
  }
  await db.execute(sql.raw(statement));
};

/** Apply the committed setting omitted by schema push. */
export const installPgliteChatSecretRls = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    nodePath.join(DRIZZLE_DIR, "20261008090000_chat_secrets", "migration.sql"),
  );
  for (const table of ["chat_secrets"]) {
    const statement = statements.find((candidate) =>
      executableSql(candidate).startsWith(
        `ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY`,
      ),
    );
    if (statement === undefined) {
      panic("Chat secret FORCE RLS migration statement is missing");
    }
    await db.execute(sql.raw(statement));
  }
};

const PDF_SIGNING_TOKEN_SCOPE_STATEMENT_PREFIXES = [
  'ALTER TABLE "pdf_signing_sessions"\n  FORCE ROW LEVEL SECURITY',
  "CREATE FUNCTION",
  "REVOKE ALL ON FUNCTION",
  "GRANT EXECUTE ON FUNCTION",
] as const;

/** Apply the presence migration's forced owner boundary, which schema push omits. */
export const installPgliteDesktopPresenceRls = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statement = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261004120300_desktop_presence",
      "migration.sql",
    ),
  ).find((candidate) =>
    executableSql(candidate).startsWith(
      'ALTER TABLE "desktop_presence" FORCE ROW LEVEL SECURITY',
    ),
  );
  if (!statement) {
    panic("Desktop presence FORCE RLS migration statement is missing");
  }
  await db.execute(sql.raw(statement));
};

/**
 * Install what schema push cannot say about PDF signing sessions: forced row
 * security and the token-scope lookups the desktop's calls go through.
 */
export const installPglitePdfSigningTokenScopes = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    PDF_SIGNING_SESSIONS_MIGRATION_PATH,
  ).filter((statement) =>
    PDF_SIGNING_TOKEN_SCOPE_STATEMENT_PREFIXES.some((prefix) =>
      executableSql(statement).startsWith(prefix),
    ),
  );
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

const INVOICE_SENDS_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261117170100_invoice_sends",
  "migration.sql",
);

const INVOICE_LINK_STATEMENT_PREFIXES = [
  'CREATE FUNCTION "invoice_sends_guard_update"',
  'REVOKE ALL ON FUNCTION "invoice_sends_guard_update"',
  'CREATE TRIGGER "invoice_sends_immutable"',
  'CREATE FUNCTION "invoice_link_settlement"',
  'REVOKE ALL ON FUNCTION "invoice_link_settlement"',
  'GRANT EXECUTE ON FUNCTION "invoice_link_settlement"',
  'CREATE FUNCTION "invoice_link_mark_viewed"',
  'REVOKE ALL ON FUNCTION "invoice_link_mark_viewed"',
  'GRANT EXECUTE ON FUNCTION "invoice_link_mark_viewed"',
  'ALTER TABLE "invoice_sends" FORCE ROW LEVEL SECURITY',
  'CREATE FUNCTION "invoice_link_scope"',
  'REVOKE ALL ON FUNCTION "invoice_link_scope"',
  'GRANT EXECUTE ON FUNCTION "invoice_link_scope"',
  'CREATE FUNCTION "invoice_sends_organization_count"',
  'REVOKE ALL ON FUNCTION "invoice_sends_organization_count"',
  'GRANT EXECUTE ON FUNCTION "invoice_sends_organization_count"',
  'CREATE FUNCTION "invoice_link_invoice"',
  'REVOKE ALL ON FUNCTION "invoice_link_invoice"',
  'GRANT EXECUTE ON FUNCTION "invoice_link_invoice"',
  'CREATE FUNCTION "invoice_link_lines"',
  'REVOKE ALL ON FUNCTION "invoice_link_lines"',
  'GRANT EXECUTE ON FUNCTION "invoice_link_lines"',
  'CREATE FUNCTION "invoice_link_time"',
  'REVOKE ALL ON FUNCTION "invoice_link_time"',
  'GRANT EXECUTE ON FUNCTION "invoice_link_time"',
  'CREATE FUNCTION "invoice_link_expenses"',
  'REVOKE ALL ON FUNCTION "invoice_link_expenses"',
  'GRANT EXECUTE ON FUNCTION "invoice_link_expenses"',
  'CREATE FUNCTION "invoice_link_seller"',
  'REVOKE ALL ON FUNCTION "invoice_link_seller"',
  'GRANT EXECUTE ON FUNCTION "invoice_link_seller"',
  'CREATE FUNCTION "invoice_link_matters"',
  'REVOKE ALL ON FUNCTION "invoice_link_matters"',
  'GRANT EXECUTE ON FUNCTION "invoice_link_matters"',
  'CREATE FUNCTION "invoice_link_original"',
  'REVOKE ALL ON FUNCTION "invoice_link_original"',
  'GRANT EXECUTE ON FUNCTION "invoice_link_original"',
] as const;

/**
 * Install what schema push cannot say about invoice sends: forced row
 * security, the token lookup an invoice link goes through, and the
 * organization-wide send count.
 */
export const installPgliteInvoiceLinks = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    INVOICE_SENDS_MIGRATION_PATH,
  ).filter((statement) =>
    INVOICE_LINK_STATEMENT_PREFIXES.some((prefix) =>
      executableSql(statement).startsWith(prefix),
    ),
  );
  if (statements.length !== INVOICE_LINK_STATEMENT_PREFIXES.length) {
    panic("Invoice link migration statements are missing");
  }
  const balance = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261222214001_invoice_link_refunds",
      "migration.sql",
    ),
  ).filter((statement) =>
    executableSql(statement).includes('"invoice_link_balance"'),
  );
  if (balance.length !== 3) {
    panic("Invoice link refund projection or its grants are missing");
  }
  for (const statement of [...statements, ...balance]) {
    await db.execute(sql.raw(statement));
  }
  await replacePgliteInvoiceLinkDocument(db);
};

/** Install the projection and both access checks in the caller's transaction. */
export const replacePgliteInvoiceLinkDocument = async (db: PgliteSchemaDb) => {
  const invoice = readMigrationStatements(
    latestInvoiceLinkMigration('CREATE FUNCTION public."invoice_link_invoice"'),
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      source.startsWith("DO $invoice_link_acl$") ||
      source.includes('FUNCTION public."invoice_link_invoice"')
    );
  });
  if (invoice.length !== 6) {
    panic("Invoice link document projection, ACL checks or grants are missing");
  }
  for (const statement of invoice) {
    await db.execute(sql.raw(statement));
  }
};

const INVOICE_LINK_SELLER_STATEMENT_PREFIXES = [
  'DROP FUNCTION "invoice_link_seller"',
  'CREATE FUNCTION "invoice_link_seller"',
  'REVOKE ALL ON FUNCTION "invoice_link_seller"',
  'GRANT EXECUTE ON FUNCTION "invoice_link_seller"',
] as const;

/**
 * The newest migration that recreates an invoice link projection.
 * Found, not named, so a migration adding a column to it cannot leave tests
 * on an older definition. Migrations sort by their timestamp prefix.
 */
const latestInvoiceLinkMigration = (recreated: string): string => {
  for (const directory of readdirSync(DRIZZLE_DIR).toSorted().toReversed()) {
    const migrationPath = nodePath.join(
      DRIZZLE_DIR,
      directory,
      "migration.sql",
    );
    if (
      existsSync(migrationPath) &&
      readMigrationStatements(migrationPath).some((statement) =>
        executableSql(statement).startsWith(recreated),
      )
    ) {
      return migrationPath;
    }
  }
  return panic(`No migration contains ${recreated}`);
};

/**
 * Replace the invoice link's seller projection with its latest definition.
 * Runs after `installPgliteInvoiceLinks` created the first one.
 */
export const installPgliteInvoiceLinkSeller = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    latestInvoiceLinkMigration(INVOICE_LINK_SELLER_STATEMENT_PREFIXES[1]),
  ).filter((statement) =>
    INVOICE_LINK_SELLER_STATEMENT_PREFIXES.some((prefix) =>
      executableSql(statement).startsWith(prefix),
    ),
  );
  if (statements.length !== INVOICE_LINK_SELLER_STATEMENT_PREFIXES.length) {
    panic("Invoice link seller migration statements are missing");
  }
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

const INVOICE_ADVANCE_DEDUCTIONS_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261201031500_invoice_advance_deductions",
  "migration.sql",
);

const INVOICE_ADVANCE_DEDUCTION_STATEMENT_PREFIXES = [
  "CREATE FUNCTION public.stella_invoice_advance_deduction_guard()",
  "REVOKE ALL ON FUNCTION public.stella_invoice_advance_deduction_guard()",
  "CREATE TRIGGER invoice_advance_deductions_guard ",
  "CREATE TRIGGER invoice_payments_advance_deduction_guard ",
  "CREATE TRIGGER invoices_advance_deduction_guard ",
  'CREATE FUNCTION "invoice_link_advance_deductions"',
  'REVOKE ALL ON FUNCTION "invoice_link_advance_deductions"',
  'GRANT EXECUTE ON FUNCTION "invoice_link_advance_deductions"',
] as const;

/**
 * Install what schema push cannot say about advance deductions: the guard
 * every writer of a deduction, a payment or an invoice goes through, and the
 * projection an invoice link reads the deductions with. Runs after the
 * invoice link scope it joins.
 */
export const installPgliteInvoiceAdvanceDeductions = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    INVOICE_ADVANCE_DEDUCTIONS_MIGRATION_PATH,
  ).filter((statement) =>
    INVOICE_ADVANCE_DEDUCTION_STATEMENT_PREFIXES.some((prefix) =>
      executableSql(statement).startsWith(prefix),
    ),
  );
  if (
    statements.length !== INVOICE_ADVANCE_DEDUCTION_STATEMENT_PREFIXES.length
  ) {
    panic("Invoice advance deduction migration statements are missing");
  }
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

/** Schema push omits the scoped, owner-executed run-id collision lookup. */
export const installPgliteChatTurnRunIdLookup = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const prefixes = [
    "CREATE OR REPLACE FUNCTION public.chat_turn_run_id_taken",
    "REVOKE ALL ON FUNCTION public.chat_turn_run_id_taken",
    "GRANT EXECUTE ON FUNCTION public.chat_turn_run_id_taken",
  ] as const;
  const statements = readMigrationStatements(
    CHAT_TURN_RUN_OWNERSHIP_MIGRATION_PATH,
  ).filter((statement) =>
    prefixes.some((prefix) => executableSql(statement).startsWith(prefix)),
  );
  if (statements.length !== prefixes.length) {
    panic("Chat turn run-id lookup migration statements are missing");
  }
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

const STATUTE_CITATION_COUNT_STATEMENT_PREFIXES = [
  'INSERT INTO "case_law_statute_citation_count_state"',
  "CREATE FUNCTION",
  "CREATE TRIGGER",
] as const;

/** Install the count state and trigger invariants omitted by schema push. */
const STATUTE_CITATION_PROJECTION_MIGRATIONS = [
  "20261010212100_case_law_publication_filter",
  "20261022230000_provision_citation_anchor_lineage",
] as const;

const definedFunctionsOf = (migration: string): string[] =>
  Array.from(
    readFileSync(
      nodePath.join(DRIZZLE_DIR, migration, "migration.sql"),
      "utf-8",
    ).matchAll(/CREATE OR REPLACE FUNCTION "([^"]+)"/gu),
    ([, name]) => name ?? "",
  );

/**
 * The projection's migrations, then every later one that redefines a
 * function they install, oldest first: the schema runs the newest definition
 * of each, and no redefinition can be left out of the replay.
 */
const statuteCitationProjectionMigrations = (): string[] => {
  const installed = new Set(
    STATUTE_CITATION_PROJECTION_MIGRATIONS.flatMap(definedFunctionsOf),
  );
  const last = STATUTE_CITATION_PROJECTION_MIGRATIONS.at(-1) ?? "";
  const later = readdirSync(DRIZZLE_DIR)
    .filter((name) => /^\d{14}_/u.test(name) && name > last)
    .toSorted()
    .filter((name) =>
      definedFunctionsOf(name).some((defined) => installed.has(defined)),
    );
  return [...STATUTE_CITATION_PROJECTION_MIGRATIONS, ...later];
};

export const installPgliteStatuteCitationCounts = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    STATUTE_CITATION_COUNTS_MIGRATION_PATH,
  ).filter((statement) =>
    STATUTE_CITATION_COUNT_STATEMENT_PREFIXES.some((prefix) =>
      executableSql(statement).startsWith(prefix),
    ),
  );
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
  for (const statement of readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20260916110000_published_statute_citation_counts",
      "migration.sql",
    ),
  ).filter((candidate) => !executableSql(candidate).startsWith("SET "))) {
    await db.execute(sql.raw(statement));
  }
  for (const migration of statuteCitationProjectionMigrations()) {
    for (const statement of readMigrationStatements(
      nodePath.join(DRIZZLE_DIR, migration, "migration.sql"),
    ).filter((candidate) => !executableSql(candidate).startsWith("SET "))) {
      await db.execute(sql.raw(statement));
    }
  }
};

const PROVISION_EXTRACTION_STATE_STATEMENT_PREFIXES = [
  "CREATE FUNCTION",
  "CREATE OR REPLACE FUNCTION",
  "CREATE TRIGGER",
  "REVOKE ALL ON FUNCTION",
  "GRANT EXECUTE ON FUNCTION",
] as const;

/**
 * Install the provision extraction functions and triggers, including the
 * decision enqueue trigger, which declarative schema push omits.
 */
export const installPgliteProvisionExtractionState = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  for (const migrationPath of [
    PROVISION_EXTRACTION_STATE_MIGRATION_PATH,
    PROVISION_BACKFILL_MIGRATION_PATH,
    PROVISION_READ_STATUS_MIGRATION_PATH,
    PROVISION_READER_GRANTS_MIGRATION_PATH,
    PROVISION_SCOPE_TRANSITION_KEYSET_MIGRATION_PATH,
    PROVISION_PENDING_SINCE_MIGRATION_PATH,
    PROVISION_REDACTION_RETIREMENT_MIGRATION_PATH,
    PROVISION_REVISION_ADVANCE_MIGRATION_PATH,
  ]) {
    const statements = readMigrationStatements(migrationPath).filter(
      (statement) =>
        PROVISION_EXTRACTION_STATE_STATEMENT_PREFIXES.some((prefix) =>
          executableSql(statement).startsWith(prefix),
        ),
    );
    for (const statement of statements) {
      await db.execute(sql.raw(statement));
    }
  }
};

const CORPUS_PROJECTION_REVISION_STATEMENT_PREFIXES = [
  "CREATE FUNCTION",
  "CREATE OR REPLACE FUNCTION",
  "REVOKE ALL ON FUNCTION",
  "GRANT EXECUTE ON FUNCTION",
  "CREATE TRIGGER",
  'ALTER TABLE "corpus_index_projection_states" ENABLE ALWAYS TRIGGER',
] as const;

/** Install the projection mutation fence omitted by declarative schema push. */
export const installPgliteCorpusProjectionRevisionFence = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  for (const migrationPath of CORPUS_PROJECTION_REVISION_MIGRATION_PATHS) {
    const statements = readMigrationStatements(migrationPath).filter(
      (statement) =>
        CORPUS_PROJECTION_REVISION_STATEMENT_PREFIXES.some((prefix) =>
          executableSql(statement).startsWith(prefix),
        ),
    );
    for (const statement of statements) {
      await db.execute(sql.raw(statement));
    }
  }
};

const CORPUS_PROJECTION_WORK_SCHEDULE_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20260826003700_corpus_projection_work_schedule",
  "migration.sql",
);

/**
 * Install the guard that refuses a projection state whose desired state
 * changes while its work is not reset, omitted by declarative schema push.
 */
export const installPgliteCorpusProjectionWorkGuard = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    CORPUS_PROJECTION_WORK_SCHEDULE_MIGRATION_PATH,
  ).filter((statement) => {
    const executable = executableSql(statement);
    return (
      executable.startsWith(
        'CREATE FUNCTION "guard_corpus_index_projection_work_state"',
      ) ||
      executable.startsWith(
        'CREATE TRIGGER "corpus_index_projection_states_work_guard"',
      )
    );
  });
  if (statements.length !== 2) {
    panic("The projection work schedule migration no longer holds its guard");
  }
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

/** The functions the intents update guard calls, then the guard itself. */
const CORPUS_PROJECTION_INTENT_UPDATE_GUARD_FUNCTIONS = [
  "corpus_index_projection_queued_copy_is_kept",
  "corpus_index_projection_intent_transition_allowed",
  "guard_corpus_index_projection_intent_update",
] as const;

const CORPUS_PROJECTION_INTENT_UPDATE_GUARD_TRIGGER =
  'CREATE TRIGGER "corpus_index_projection_intents_update_guard"';

/**
 * The newest migration statement that starts with `matches`. Found, not
 * named, so a migration that replaces the guard moves the tests with it.
 * Migrations sort by their timestamp prefix; within one, the last wins.
 */
const latestMigrationStatement = (
  matches: (executable: string) => boolean,
  description: string,
): string => {
  for (const directory of readdirSync(DRIZZLE_DIR).toSorted().toReversed()) {
    const migrationPath = nodePath.join(
      DRIZZLE_DIR,
      directory,
      "migration.sql",
    );
    if (!existsSync(migrationPath)) {
      continue;
    }
    const found = readMigrationStatements(migrationPath).findLast((statement) =>
      matches(executableSql(statement)),
    );
    if (found !== undefined) {
      return found;
    }
  }
  return panic(`No migration defines ${description}`);
};

/**
 * Install the lifecycle guard on projection intents, omitted by declarative
 * schema push: the transitions a revision may take and the instants that
 * never change once recorded. Each function at its latest definition, then
 * the trigger, so a suite that drives a revision through its lifecycle runs
 * against the rules production enforces.
 */
export const installPgliteCorpusProjectionIntentUpdateGuard = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const functions = CORPUS_PROJECTION_INTENT_UPDATE_GUARD_FUNCTIONS.map(
    (name) => {
      const definition = new RegExp(
        String.raw`^CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+"?${name}"?\s*\(`,
        "u",
      );
      return latestMigrationStatement(
        (executable) => definition.test(executable),
        `function ${name}`,
      );
    },
  );
  const trigger = latestMigrationStatement(
    (executable) =>
      executable.startsWith(CORPUS_PROJECTION_INTENT_UPDATE_GUARD_TRIGGER),
    "the projection intents update guard trigger",
  );
  for (const statement of [...functions, trigger]) {
    await db.execute(
      sql.raw(
        statement.replace(/^CREATE FUNCTION/mu, "CREATE OR REPLACE FUNCTION"),
      ),
    );
  }
};

const SERVICE_OAUTH_CLIENTS_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261009190500_service_oauth_clients",
  "migration.sql",
);
const SERVICE_CLIENT_CREDENTIAL_STATEMENT_PREFIXES = [
  "CREATE FUNCTION",
  "CREATE TRIGGER",
] as const;

/** Install the trigger that removes a service binding's credential with it. */
export const installPgliteServiceClientCredentialCascade = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    SERVICE_OAUTH_CLIENTS_MIGRATION_PATH,
  ).filter((statement) =>
    SERVICE_CLIENT_CREDENTIAL_STATEMENT_PREFIXES.some((prefix) =>
      executableSql(statement).startsWith(prefix),
    ),
  );
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

const CASE_LAW_COVERAGE_SUMMARY_MIGRATIONS = [
  "20261027160000_case_law_coverage_summary",
  "20261029141500_case_law_coverage_snapshot_freshness",
  "20261215190100_case_law_coverage_summary_v1_contract",
] as const;

/** Install the summary reader and its privileges from the committed migrations, in order. */
export const installPgliteCaseLawCoverageSummary = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = CASE_LAW_COVERAGE_SUMMARY_MIGRATIONS.flatMap((migration) =>
    readMigrationStatements(
      nodePath.join(DRIZZLE_DIR, migration, "migration.sql"),
    ),
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      source.startsWith("CREATE FUNCTION") ||
      source.startsWith("REVOKE ALL ON FUNCTION") ||
      source.startsWith("GRANT EXECUTE ON FUNCTION") ||
      source.startsWith("DROP FUNCTION") ||
      source.startsWith('ALTER TABLE "case_law_coverage_summaries" FORCE')
    );
  });
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

/** Install the country invariant directly from its committed migration. */
export const installPgliteCaseLawCountryShape = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261016010000_case_law_country_uppercase",
      "migration.sql",
    ),
  );
  for (const statement of statements) {
    const source = executableSql(statement);
    if (
      source.startsWith("CREATE OR REPLACE FUNCTION") ||
      source.startsWith("DROP TRIGGER") ||
      source.startsWith("CREATE TRIGGER")
    ) {
      await db.execute(sql.raw(statement));
    }
  }
};

const LEGISLATION_PAYLOAD_REVISION_STATEMENT_PREFIXES = [
  'ALTER TABLE "legislation_work_changes" FORCE ROW LEVEL SECURITY',
  "CREATE FUNCTION",
  "CREATE TRIGGER",
] as const;

/**
 * Install the triggers and forced row security that schema push omits, then
 * the function body later migrations replaced, so the tests run the body
 * production runs.
 */
export const installPgliteLegislationPayloadRevision = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = [
    ...readMigrationStatements(
      LEGISLATION_PAYLOAD_REVISION_MIGRATION_PATH,
    ).filter((statement) =>
      LEGISLATION_PAYLOAD_REVISION_STATEMENT_PREFIXES.some((prefix) =>
        executableSql(statement).startsWith(prefix),
      ),
    ),
    ...readMigrationStatements(
      LEGISLATION_PAYLOAD_REVISION_CLASSIFICATION_MIGRATION_PATH,
    ).filter((statement) =>
      executableSql(statement).startsWith("CREATE OR REPLACE FUNCTION"),
    ),
    ...readMigrationStatements(
      nodePath.join(
        DRIZZLE_DIR,
        "20270101094532_legislation_inline_script_version",
        "migration.sql",
      ),
    ).filter((statement) =>
      /^(?:CREATE (?:FUNCTION|TRIGGER)|REVOKE ALL ON FUNCTION) /u.test(
        executableSql(statement),
      ),
    ),
    ...readMigrationStatements(
      nodePath.join(
        DRIZZLE_DIR,
        "20270101123500_legislation_applicability_and_taken_down",
        "migration.sql",
      ),
    ).filter((statement) =>
      /^(?:CREATE (?:FUNCTION|TRIGGER)|REVOKE ALL ON FUNCTION) /u.test(
        executableSql(statement),
      ),
    ),
    ...readMigrationStatements(
      nodePath.join(
        DRIZZLE_DIR,
        "20270101123501_legislation_corrections",
        "migration.sql",
      ),
    ).filter((statement) =>
      /^(?:CREATE (?:FUNCTION|TRIGGER)|REVOKE ALL ON FUNCTION) /u.test(
        executableSql(statement),
      ),
    ),
  ];
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

const LEGISLATION_EXPRESSION_IDENTITY_STATEMENT_PREFIXES = [
  "CREATE OR REPLACE FUNCTION",
  "CREATE TRIGGER",
] as const;

/** Install the namespace and expression-id guards that schema push omits. */
export const installPgliteLegislationExpressionIdentity = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    LEGISLATION_EXPRESSION_IDENTITY_MIGRATION_PATH,
  )
    .concat(
      readMigrationStatements(
        nodePath.join(
          DRIZZLE_DIR,
          "20261019091000_legislation_publisher_identity",
          "migration.sql",
        ),
      ),
    )
    .filter((statement) =>
      LEGISLATION_EXPRESSION_IDENTITY_STATEMENT_PREFIXES.some((prefix) =>
        executableSql(statement).startsWith(prefix),
      ),
    );
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

/**
 * Install the fence that rejects a write of a decision's publisher hash that
 * does not advance its observation order.
 */
export const installPgliteCaseLawObservationFence = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    CASE_LAW_OBSERVATION_FENCE_MIGRATION_PATH,
  ).filter((statement) => !executableSql(statement).startsWith("SET "));
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

/** Install the record of dropped copies from the production migration after schema push. */
export const installPgliteCaseLawDroppedCopies = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261223224136_case_law_dropped_copies",
      "migration.sql",
    ),
  ).filter((statement) =>
    /^CREATE (?:FUNCTION|TRIGGER) /u.test(executableSql(statement)),
  );
  if (statements.length !== 11) {
    panic("Expected the three dropped-copy functions and eight triggers");
  }
  for (const statement of statements) {
    // db-await-in-loop: each function precedes the triggers that execute it
    await db.execute(sql.raw(statement));
  }
};

/** Install parsed-input invalidation from the production migration after schema push. */
export const installPgliteCaseLawParsedSourceInvalidation = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261022120000_case_law_batch_slots",
      "migration.sql",
    ),
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      source.startsWith("CREATE FUNCTION invalidate_case_law_parsed_source") ||
      source.startsWith(
        "CREATE TRIGGER case_law_decisions_parsed_source_invalidation",
      )
    );
  });
  if (statements.length !== 2) {
    panic("Expected the parsed-source invalidation function and trigger");
  }
  const replacements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261030044733_case_law_extraction_warnings_generation",
      "migration.sql",
    ),
  ).filter((statement) =>
    executableSql(statement).startsWith(
      "CREATE OR REPLACE FUNCTION invalidate_case_law_parsed_source",
    ),
  );
  if (replacements.length !== 1) {
    panic("Expected the latest parsed-source invalidation function");
  }
  const storageMove = payloadStorageMoveStatements(
    "CREATE OR REPLACE FUNCTION invalidate_case_law_parsed_source",
  );
  for (const statement of [
    ...statements,
    ...replacements,
    ...storageMove,
    // The parsed-input state is derived from the row the invalidation leaves.
    ...caseLawParsedInputStateStatements(),
    ...caseLawListingOnlyStatements(),
    // Published reads the listing-only value derived just before it.
    ...caseLawPublishedStatements(),
  ]) {
    await db.execute(sql.raw(statement));
  }
};

/**
 * The parsed-input state's comparison function, trigger function and trigger,
 * read from the production migration, for test databases built without it.
 */
export const caseLawParsedInputStateStatements = (): string[] => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261101224034_case_law_parsed_input_state",
      "migration.sql",
    ),
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      source.startsWith(
        "CREATE OR REPLACE FUNCTION case_law_parsed_input_state",
      ) ||
      source.startsWith(
        "CREATE OR REPLACE FUNCTION derive_case_law_parsed_input_state",
      ) ||
      source.startsWith(
        "CREATE TRIGGER case_law_decisions_zz_parsed_input_state",
      )
    );
  });
  if (statements.length !== 3) {
    panic("Expected the parsed-input state functions and trigger");
  }
  return statements;
};

/**
 * The listing-only column's derivation function, trigger function and
 * trigger, read from the production migration; the column itself comes from
 * the schema push.
 */
const caseLawListingOnlyStatements = (): string[] => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261209090911_case_law_listing_only",
      "migration.sql",
    ),
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      source.startsWith("CREATE OR REPLACE FUNCTION case_law_listing_only") ||
      source.startsWith(
        "CREATE OR REPLACE FUNCTION derive_case_law_listing_only",
      ) ||
      source.startsWith("CREATE TRIGGER case_law_decisions_zz_listing_only")
    );
  });
  if (statements.length !== 3) {
    panic("Expected the listing-only functions and trigger");
  }
  return statements;
};

/**
 * The published column's derivation function, trigger function and trigger,
 * plus the listing-only trigger function it re-creates, read from the
 * production migration; the column comes from the schema push.
 */
const caseLawPublishedStatements = (): string[] => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261209133915_case_law_published",
      "migration.sql",
    ),
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      source.startsWith("CREATE OR REPLACE FUNCTION case_law_published") ||
      source.startsWith(
        "CREATE OR REPLACE FUNCTION derive_case_law_published",
      ) ||
      source.startsWith(
        "CREATE OR REPLACE FUNCTION derive_case_law_listing_only",
      ) ||
      source.startsWith(
        "CREATE TRIGGER case_law_decisions_zz_listing_only_published",
      )
    );
  });
  if (statements.length !== 4) {
    panic("Expected the published functions and trigger");
  }
  return statements;
};

/**
 * Install the content-change stamp's function and trigger from the production
 * migration after schema push, which already holds the column.
 */
export const installPgliteCaseLawContentChangedAt = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261117160000_case_law_content_changed_at",
      "migration.sql",
    ),
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      source.startsWith("CREATE FUNCTION stamp_case_law_content_change") ||
      source.startsWith(
        "CREATE TRIGGER case_law_decisions_zy_content_changed_at",
      )
    );
  });
  if (statements.length !== 2) {
    panic("Expected the content-change stamp function and trigger");
  }
  // The size column comes from the schema push; its trigger and the stamp
  // that compares it come from their migration.
  const fulltextBytes = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261209055808_case_law_fulltext_bytes",
      "migration.sql",
    ),
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      source.startsWith("CREATE FUNCTION derive_case_law_fulltext_bytes") ||
      source.startsWith(
        "CREATE TRIGGER case_law_decisions_zx_fulltext_bytes",
      ) ||
      source.startsWith(
        "CREATE OR REPLACE FUNCTION stamp_case_law_content_change",
      ) ||
      source.startsWith("CREATE FUNCTION stamp_case_law_structure_change") ||
      source.startsWith(
        "CREATE TRIGGER case_law_decisions_zy_content_changed_at_structure",
      )
    );
  });
  if (fulltextBytes.length !== 5) {
    panic(
      "Expected the full-text size function and trigger, the stamp, and the structure stamp's function and trigger",
    );
  }
  for (const statement of [
    ...statements,
    ...payloadStorageMoveStatements(
      "CREATE OR REPLACE FUNCTION stamp_case_law_content_change",
    ),
    ...fulltextBytes,
  ]) {
    await db.execute(sql.raw(statement));
  }
};

/**
 * The payload storage-move predicate and one trigger function's replacement
 * that calls it, read from the production migration. Either installer may run
 * first or alone, so each takes the predicate, which replaces itself.
 */
const payloadStorageMoveStatements = (replacement: string): string[] => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261209050402_case_law_payload_storage_move",
      "migration.sql",
    ),
  );
  const predicate = statements.filter((statement) =>
    executableSql(statement).startsWith(
      "CREATE OR REPLACE FUNCTION case_law_payload_storage_move",
    ),
  );
  const replaced = statements.filter((statement) =>
    executableSql(statement).startsWith(replacement),
  );
  if (predicate.length !== 1 || replaced.length !== 1) {
    panic("Expected the storage-move predicate and its caller", {
      replacement,
    });
  }
  return [...predicate, ...replaced];
};

/** Install the trigger that stores every citation's identifier match key. */
export const installPgliteCitationIdentifierMatchKey = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261126120000_case_law_citation_match_key",
      "migration.sql",
    ),
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      source.startsWith(
        "CREATE FUNCTION case_law_citations_identifier_match_key",
      ) ||
      source.startsWith(
        "CREATE TRIGGER case_law_citations_identifier_match_key",
      )
    );
  });
  if (statements.length !== 2) {
    panic("Expected the citation match-key function and trigger");
  }
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

/**
 * Install the sitemap change-log functions and triggers from the production
 * migration after schema push.
 */
export const installPgliteCaseLawSitemapChanges = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261029140900_case_law_sitemap_changes",
      "migration.sql",
    ),
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      source.startsWith('CREATE FUNCTION "log_case_law_sitemap_') ||
      source.startsWith('CREATE TRIGGER "case_law_')
    );
  });
  if (statements.length !== 8) {
    panic("Expected the three sitemap change functions and five triggers");
  }
  for (const statement of statements) {
    await db.execute(
      sql.raw(
        executableSql(statement).startsWith(
          'CREATE TRIGGER "case_law_decisions_sitemap_update"',
        )
          ? latestMigrationStatementContaining(
              'TRIGGER "case_law_decisions_sitemap_update"\nAFTER UPDATE',
            )
          : statement,
      ),
    );
  }
  // A later updated_at alone is queued as a touch, not as a month.
  for (const fragment of [
    'CREATE FUNCTION "log_case_law_sitemap_decision_touch"',
    'CREATE TRIGGER "case_law_decisions_sitemap_touch"',
  ]) {
    // db-await-in-loop: the function precedes the trigger that executes it
    await db.execute(sql.raw(latestMigrationStatementContaining(fragment)));
  }
};

/**
 * Install the ranking-signal change functions and triggers from the production
 * migration after schema push, which creates the table but has no construct
 * for a function or a trigger.
 */
export const installPgliteCaseLawRankingSignalChanges = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261104180000_case_law_ranking_signal_changes",
      "migration.sql",
    ),
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      source.startsWith(
        'CREATE FUNCTION "case_law_citation_authority_bucket"',
      ) ||
      source.startsWith('CREATE FUNCTION "log_case_law_ranking_signal_') ||
      source.startsWith('CREATE TRIGGER "case_law_decisions_ranking_signal_')
    );
  });
  if (statements.length !== 7) {
    panic(
      "Expected the bucket function, two change functions and four triggers",
    );
  }
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

/**
 * Install the triggers that queue a delete task when a revision gains its
 * delete receipt; schema push creates the queue table but not its writers.
 */
export const installPgliteCorpusProjectionDeleteTasks = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261118193000_corpus_projection_delete_tasks",
      "migration.sql",
    ),
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      source.startsWith(
        'CREATE FUNCTION "queue_corpus_projection_delete_task"',
      ) ||
      source.startsWith(
        'CREATE TRIGGER "corpus_projection_intents_delete_task_',
      ) ||
      source.startsWith(
        'ALTER TABLE "corpus_index_projection_delete_tasks" FORCE ROW LEVEL SECURITY',
      )
    );
  });
  // Schema push enables row security but does not force it; production does.
  if (statements.length !== 4) {
    panic(
      "Expected the delete task queue function, its two triggers and forced row security",
    );
  }
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

const ORGANIZATION_MEMBER_CAPACITY_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261003120100_organization_member_capacity",
  "migration.sql",
);

/** Install the migration-owned matter-contact capacity guard after schema push. */
export const installPgliteWorkspaceContactCapacity = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261003125100_workspace_contact_capacity",
      "migration.sql",
    ),
  ).filter((statement) => !executableSql(statement).startsWith("SET "));
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

const ORGANIZATION_MEMBER_CAPACITY_STATEMENT_PREFIXES = [
  "CREATE FUNCTION",
  "CREATE OR REPLACE FUNCTION",
  "REVOKE ALL ON FUNCTION",
  "GRANT EXECUTE ON FUNCTION",
  "CREATE TRIGGER",
] as const;

/**
 * Install membership capacity, ownership, matter-membership reference and
 * effective-policy functions omitted by schema push.
 */
export const installPgliteOrganizationMemberCapacity = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = [
    ...readMigrationStatements(ORGANIZATION_MEMBER_CAPACITY_MIGRATION_PATH),
    ...readMigrationStatements(
      nodePath.join(
        DRIZZLE_DIR,
        "20261003123700_membership_role_invariants",
        "migration.sql",
      ),
    ),
    ...readMigrationStatements(
      nodePath.join(
        DRIZZLE_DIR,
        "20261004001000_matter_membership_organization_membership",
        "migration.sql",
      ),
    ),
    // The effective-policy owner replaces the capacity function above and
    // adds the storage capacity read.
    ...readMigrationStatements(
      nodePath.join(
        DRIZZLE_DIR,
        "20261005090300_organization_effective_policy",
        "migration.sql",
      ),
    ),
    // A missing access state admits only the creation membership.
    ...readMigrationStatements(
      nodePath.join(
        DRIZZLE_DIR,
        "20261023160000_organization_access_state_origin",
        "migration.sql",
      ),
    ),
    ...readMigrationStatements(
      nodePath.join(
        DRIZZLE_DIR,
        "20261025120000_manual_entitlement_period_bound",
        "migration.sql",
      ),
    ),
    latestMigrationStatementContaining(
      'CREATE OR REPLACE FUNCTION "organization_member_capacity"(',
    ),
  ].filter((statement) =>
    ORGANIZATION_MEMBER_CAPACITY_STATEMENT_PREFIXES.some((prefix) =>
      executableSql(statement).startsWith(prefix),
    ),
  );
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

/** Install the legal-hold delete backstop on matters, items and matter contacts. */
export const installPgliteLegalHoldDeleteBackstop = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    nodePath.join(DRIZZLE_DIR, "20261114235900_legal_holds", "migration.sql"),
  ).filter((statement) =>
    /^(?:CREATE FUNCTION|CREATE TRIGGER|REVOKE ALL ON FUNCTION)\s/u.test(
      executableSql(statement),
    ),
  );
  if (statements.length !== 5) {
    panic(
      "Expected the legal-hold backstop function, its revoke and three triggers",
    );
  }
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

/** The migrations that define the hold checks' owner-run reads, in order. */
const LEGAL_HOLD_READ_MIGRATIONS = [
  "20261218191721_chat_subagent_runs",
  "20261219073719_matter_derived_record_holds",
] as const;

/** The statements that define the hold checks' owner-run reads, in order. */
export const readLegalHoldReads = (): string[] =>
  LEGAL_HOLD_READ_MIGRATIONS.flatMap((migration) => {
    const statements = readMigrationStatements(
      nodePath.join(DRIZZLE_DIR, migration, "migration.sql"),
    ).filter((statement) =>
      /^(?:CREATE (?:OR REPLACE )?FUNCTION|REVOKE ALL ON FUNCTION|GRANT EXECUTE ON FUNCTION)\s/u.test(
        executableSql(statement),
      ),
    );
    return statements.length === 0
      ? panic(`Expected hold reads in ${migration}`)
      : statements;
  });

/** Install the hold checks' owner-run reads. */
export const installPgliteLegalHoldReads = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  for (const statement of readLegalHoldReads()) {
    // db-await-in-loop: a later definition replaces an earlier one.
    await db.execute(sql.raw(statement));
  }
};

/** Install the bulk contact deletion's owner-run read of client contacts. */
export const installPgliteClientContactsRead = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261219073349_client_contacts_read",
      "migration.sql",
    ),
  ).filter((statement) =>
    /^(?:CREATE FUNCTION|REVOKE ALL ON FUNCTION|GRANT EXECUTE ON FUNCTION)\s/u.test(
      executableSql(statement),
    ),
  );
  if (statements.length !== 3) {
    panic("Expected the client contacts read with its revoke and its grant");
  }
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

/** Install migration-owned timer signals and grants omitted by schema push. */
/** Install the chat stored-content egress fences on threads and memberships. */
export const installPgliteChatStoredContentEgress = async (
  db: PgliteSchemaDb,
) => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261028061100_chat_stored_content_egress",
      "migration.sql",
    ),
  ).filter((statement) =>
    /^(?:CREATE FUNCTION|CREATE TRIGGER|REVOKE)\s/u.test(
      executableSql(statement),
    ),
  );
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

export const installPgliteTimeEntryTimerSignals = async (
  db: PgliteSchemaDb,
) => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261003122600_timer_admin_stop",
      "migration.sql",
    ),
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      source.startsWith("CREATE FUNCTION") ||
      source.startsWith("CREATE TRIGGER") ||
      (/^(?:GRANT|REVOKE)\s/u.test(source) &&
        source.includes('ON "time_entry_timer_states"'))
    );
  });
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

/** Install the trigger that fills reconciliation columns for every writer. */
export const installPgliteFileObjectReconciliationFill = async (
  db: PgliteSchemaDb,
) => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261120170300_file_reservation_reconciliation_state",
      "migration.sql",
    ),
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      source.startsWith(
        'CREATE OR REPLACE FUNCTION "organization_file_objects_fill_reconciliation"',
      ) ||
      source.startsWith(
        'CREATE TRIGGER "organization_file_objects_fill_reconciliation"',
      )
    );
  });
  if (statements.length !== 2) {
    panic("File object reconciliation fill migration statements are missing");
  }
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

/** Install the trigger that turns a legacy payload clear into a redaction. */
export const installPgliteCaseLawLegacyRedactionFence = async (
  db: PgliteSchemaDb,
) => {
  // The current function body, attached by the trigger its first migration
  // created.
  const statementsFrom = (migration: string, prefix: string) =>
    readMigrationStatements(
      nodePath.join(DRIZZLE_DIR, migration, "migration.sql"),
    ).filter((statement) => executableSql(statement).startsWith(prefix));
  const statements = [
    ...statementsFrom(
      "20261120190700_case_law_redacted_inline_raw",
      "CREATE OR REPLACE FUNCTION fence_legacy_case_law_redaction()",
    ),
    ...statementsFrom(
      "20260731220000_case_law_redaction_fence",
      "CREATE TRIGGER case_law_decisions_legacy_redaction_fence",
    ),
  ];
  if (statements.length !== 2) {
    panic("Case-law legacy redaction fence migration statements are missing");
  }
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

/** Install the trigger that derives a playbook's document type key from scope. */
export const installPglitePlaybookDocumentTypeKey = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261003125200_playbook_document_type_reference",
      "migration.sql",
    ),
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      source.startsWith("CREATE FUNCTION") ||
      source.startsWith("CREATE TRIGGER")
    );
  });
  if (statements.length !== 2) {
    panic("Expected the playbook document type key function and trigger");
  }
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

/** Install monitoring transition triggers from their owning migrations. */
export const installPgliteSanctionsMonitoringTriggers = async (
  db: PgliteSchemaDb,
) => {
  const statements = [
    "20261003122900_sanctions_monitoring_marks",
    "20261003123000_sanctions_monitoring_backfills",
    "20261004120300_sanctions_drain_retry",
  ]
    .flatMap((migration) =>
      readMigrationStatements(
        nodePath.join(DRIZZLE_DIR, migration, "migration.sql"),
      ),
    )
    .filter((statement) => {
      const source = executableSql(statement);
      return (
        source.startsWith("CREATE FUNCTION") ||
        source.startsWith("CREATE TRIGGER")
      );
    });
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

export const installPgliteMigration = async ({
  db,
  migrationPath,
}: {
  db: PgliteSchemaDb;
  migrationPath: string;
}): Promise<void> => {
  const statements = readMigrationStatements(migrationPath);
  for (const statement of statements) {
    const executable = executableSql(statement);
    if (executable.length === 0) {
      continue;
    }
    if (isTransactionControlStatement(executable)) {
      panic(
        "A test-installed migration cannot control Drizzle's outer transaction",
      );
    }
    if (/\bCONCURRENTLY\b/iu.test(executable)) {
      panic(
        "A test-installed migration cannot run concurrent DDL inside Drizzle's transaction",
      );
    }
    if (/^SET LOCAL\b/iu.test(executable)) {
      continue;
    }
    await db.execute(sql.raw(statement));
  }
};

// Schema push supplies the columns. Use the migration for trigger behaviour
// and permissions, even if its timestamp changes before merge.
const installColumnTriggers = async (
  db: PgliteSchemaDb,
  suffix: "_editor_write_versions" | "_activity_matter_cohort",
) => {
  const directories = readdirSync(DRIZZLE_DIR).filter((name) =>
    name.endsWith(suffix),
  );
  const directory =
    (directories.length === 1 ? directories.at(0) : undefined) ??
    panic(`Expected one ${suffix} migration`);
  const migration = nodePath.join(DRIZZLE_DIR, directory, "migration.sql");
  for (const statement of readMigrationStatements(migration)) {
    if (
      /^(?:CREATE FUNCTION|REVOKE|CREATE TRIGGER)\b/iu.test(
        executableSql(statement),
      )
    ) {
      await db.execute(sql.raw(statement));
    }
  }
};

export const installPgliteEditorRevisions = async (db: PgliteSchemaDb) => {
  await installPgliteMigration({
    db,
    migrationPath: nodePath.join(
      DRIZZLE_DIR,
      "20261220140900_editor_write_revisions",
      "migration.sql",
    ),
  });
  await installColumnTriggers(db, "_editor_write_versions");
};

export const installPgliteMatterActivity = async (db: PgliteSchemaDb) =>
  await installColumnTriggers(db, "_activity_matter_cohort");

export const installPgliteDocumentProcessingPreference = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  await installPgliteMigration({
    db,
    migrationPath: nodePath.join(
      DRIZZLE_DIR,
      "20261215074000_document_processing_preference",
      "migration.sql",
    ),
  });
};

/** Derive public sanctions column grants from the migration rather than mirror them. */
export const readPglitePublicSanctionsGrants = (): string[] => {
  const migration = nodePath.join(
    DRIZZLE_DIR,
    "20261003122400_public_sanctions_reader",
    "migration.sql",
  );
  return readMigrationStatements(migration)
    .map(executableSql)
    .filter((statement) => statement.startsWith("GRANT "));
};

/** Install alias graph invariants which declarative schema push cannot express. */
export const installPgliteDecisionAliases = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = [
    "20261003123000_case_law_decision_aliases",
    "20261020130000_cross_source_decision_aliases",
    "20261209080142_case_law_decision_uuid_guard_shared",
    "20261218170000_case_law_decision_alias_pair_kind",
  ]
    .flatMap((migration) =>
      readMigrationStatements(
        nodePath.join(DRIZZLE_DIR, migration, "migration.sql"),
      ),
    )
    .filter((statement) => {
      const source = executableSql(statement);
      return (
        source.startsWith("CREATE FUNCTION") ||
        source.startsWith("CREATE OR REPLACE FUNCTION") ||
        source.includes(
          "CREATE OR REPLACE FUNCTION public.case_law_decision_alias_validate",
        ) ||
        source.startsWith("CREATE TRIGGER") ||
        source.startsWith('ALTER TABLE "case_law_decision_aliases" FORCE')
      );
    });
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

/**
 * Use the committed SQL for the projection that schema push cannot install:
 * the migration that created it, then each one that replaced its functions or
 * triggers, in order.
 */
export const installPgliteDecisionCitationStats = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  for (const migration of [
    "20261005120200_decision_citation_stats",
    "20261207230000_decision_citation_stats_published",
  ]) {
    for (const statement of readMigrationStatements(
      nodePath.join(DRIZZLE_DIR, migration, "migration.sql"),
    ).filter((candidate) => {
      const text = executableSql(candidate);
      return (
        text.startsWith("CREATE FUNCTION") ||
        text.startsWith("CREATE OR REPLACE FUNCTION") ||
        text.startsWith("CREATE TRIGGER") ||
        text.startsWith("CREATE OR REPLACE TRIGGER") ||
        text.startsWith("REVOKE ALL ON FUNCTION") ||
        text.startsWith("GRANT EXECUTE ON FUNCTION")
      );
    })) {
      await db.execute(sql.raw(statement));
    }
  }
};

/** Install the migration-owned model run counter function and the triggers
 *  that charge list verifications, fact extractions and capped document
 *  reviews to it; the Prague day function is installed before the push. */
export const installPgliteModelRunBudgets = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  // The verification error-code domain the caps migration widened.
  const runConstraints = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261005120400_list_verification_run_caps",
      "migration.sql",
    ),
  ).filter((statement) =>
    executableSql(statement).startsWith(
      "ALTER TABLE legal_list_verification_runs",
    ),
  );
  const counter = [
    "20261112203235_model_run_caps_owner",
    "20261225020000_model_run_unqueued_start",
  ]
    .flatMap((migration) =>
      readMigrationStatements(
        nodePath.join(DRIZZLE_DIR, migration, "migration.sql"),
      ),
    )
    .filter((statement) => {
      const source = executableSql(statement);
      return (
        source.startsWith("CREATE FUNCTION maintain_model_run_budget") ||
        source.startsWith(
          "CREATE OR REPLACE FUNCTION maintain_model_run_budget",
        ) ||
        source.startsWith("REVOKE ALL ON FUNCTION maintain_model_run_budget") ||
        source.startsWith("CREATE TRIGGER")
      );
    });
  for (const statement of [...runConstraints, ...counter]) {
    await db.execute(sql.raw(statement));
  }
  // The counter took over the forced list counter's table in place.
  await db.execute(
    sql.raw('ALTER TABLE "model_run_budgets" FORCE ROW LEVEL SECURITY'),
  );
};

/** Install invoice authorization and guards from the production migration after schema push. */
export const installPgliteInvoiceObjects = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = [
    ...readMigrationStatements(CLIENT_INVOICES_MIGRATION_PATH),
    ...readMigrationStatements(BILLING_ACTIVITY_HOUR_CAP_MIGRATION_PATH),
  ]
    .map(executableSql)
    .filter((statement) =>
      /^(?:CREATE (?:OR REPLACE )?FUNCTION|REVOKE ALL ON FUNCTION|GRANT EXECUTE ON FUNCTION|CREATE TRIGGER|CREATE POLICY)/u.test(
        statement,
      ),
    );
  for (const statement of statements) {
    const policy = /^CREATE POLICY (?<name>\w+) ON (?<table>\w+)/u.exec(
      statement,
    )?.groups;
    if (policy?.["name"] !== undefined && policy["table"] !== undefined) {
      // Schema push already created policies; workspace-access replay can also
      // replace them, so reinstall the owning migration's final definitions.
      await db.execute(
        sql.raw(
          `DROP POLICY IF EXISTS ${policy["name"]} ON ${policy["table"]}`,
        ),
      );
    }
    await db.execute(
      sql.raw(
        statement.replace(/^CREATE FUNCTION/u, "CREATE OR REPLACE FUNCTION"),
      ),
    );
  }
};

/** Install current timer presence from its production migration after schema push. */
export const installPgliteMatterTimerPresence = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261116190212_matter_timer_presence",
      "migration.sql",
    ),
  )
    .map(executableSql)
    .filter((statement) =>
      /^(?:CREATE FUNCTION|REVOKE ALL ON FUNCTION|GRANT EXECUTE ON FUNCTION)/u.test(
        statement,
      ),
    );
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

/** Install filing-year semantics from the committed function migration. */
export const installPgliteDecisionDocketFilingYear = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  await db.execute(sql.raw(readDecisionDocketFilingYearMigration()));
};

/** Install the policy fence that declarative schema push omits. */
export const installPgliteSharepointPolicyFence = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261120134500_sharepoint_calendar_capability",
      "migration.sql",
    ),
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      source.startsWith(
        'CREATE FUNCTION public."sharepoint_legacy_disable_calendar"',
      ) ||
      source.startsWith('CREATE TRIGGER "sharepoint_legacy_disable_calendar"')
    );
  });
  if (statements.length !== 2) {
    panic("Expected the SharePoint policy fence function and trigger");
  }
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

/** Install the chat thread share inviter guard that schema push omits. */
export const installPgliteChatThreadShareInviter = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261201130000_chat_thread_shares",
      "migration.sql",
    ),
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      source.startsWith(
        "CREATE FUNCTION public.enforce_chat_thread_share_inviter",
      ) ||
      source.startsWith(
        "REVOKE ALL ON FUNCTION public.enforce_chat_thread_share_inviter",
      ) ||
      source.startsWith(
        'CREATE TRIGGER "chat_thread_shares_inviter_owns_thread"',
      )
    );
  });
  if (statements.length !== 3) {
    panic("Expected the chat thread share inviter function, grant and trigger");
  }
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
  await installPgliteChatThreadCowork(db);
};

/**
 * Install what schema push omits for co-working in a shared thread: the
 * owner-only column guard and the shared scope lock on chat threads, and the
 * cloud-only rule for `cowork` shares, with their functions and grants.
 */
const installPgliteChatThreadCowork = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261204100100_chat_thread_cowork",
      "migration.sql",
    ),
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      source.startsWith("CREATE FUNCTION public.") ||
      source.startsWith("REVOKE ALL ON FUNCTION public.") ||
      source.startsWith("CREATE TRIGGER")
    );
  });
  if (statements.length !== 9) {
    panic("Expected the chat thread co-work functions, grants and triggers");
  }
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

/** The failure-run function and the public attempts read omitted by schema push. */
export const installPgliteCaseLawSourceAttempts = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261206070848_case_law_source_reported_total_read",
      "migration.sql",
    ),
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      source.startsWith("CREATE FUNCTION") ||
      source.startsWith("REVOKE ALL ON FUNCTION") ||
      source.startsWith("GRANT EXECUTE ON FUNCTION")
    );
  });
  if (statements.length !== 6) {
    panic("Expected the two source attempt functions with their grants");
  }
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

/** Install the production population projection triggers omitted by schema push. */
export const installPgliteCaseLawPopulationCounts = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261101022151_case_law_population_counts",
      "migration.sql",
    ),
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      source.startsWith("CREATE FUNCTION") ||
      source.startsWith("CREATE TRIGGER") ||
      source.startsWith("REVOKE ALL ON FUNCTION") ||
      source.startsWith("GRANT EXECUTE ON FUNCTION") ||
      source.startsWith("INSERT INTO public.case_law_population_seed_state") ||
      source.startsWith("CREATE VIEW public.case_law_population_counts_live")
    );
  });
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
  await db.execute(sql`SELECT public.seed_case_law_population_counts(128)`);
  await installPgliteCaseLawCalendarCounts(db);
};

/**
 * The alias retirement triggers and the guard that keeps them the only
 * writer of `retired_at`. Schema push already made the column.
 */
export const installPgliteCaseLawRetiredDecisions = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261209110213_case_law_decision_retired_at",
      "migration.sql",
    ),
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      source.startsWith("CREATE FUNCTION") ||
      source.startsWith("CREATE TRIGGER")
    );
  });
  if (statements.length !== 7) {
    panic("Expected the three retirement functions and their four triggers");
  }
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

/**
 * Update guards on erased (`redacted_at`) and withdrawn (`text_withdrawn_at`)
 * decision rows, installed from the migration's own SQL.
 */
export const installPgliteCaseLawMarkedRowRules = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  await installPgliteMigration({
    db,
    migrationPath: nodePath.join(
      DRIZZLE_DIR,
      "20261225151518_case_law_marked_row_rules",
      "migration.sql",
    ),
  });
};

/** The owner-side read that lets a decision's removal refuse while a matter links it. */
export const installPgliteCaseLawMatterLinkExists = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261210161031_case_law_matter_link_decision_restrict",
      "migration.sql",
    ),
  ).filter((statement) =>
    /^(?:CREATE FUNCTION|REVOKE|GRANT) /u.test(executableSql(statement)),
  );
  if (statements.length !== 3) {
    panic("Expected the matter link existence function and its two grants");
  }
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

/** The calendar counts' triggers, functions and view, beside the population's. */
const installPgliteCaseLawCalendarCounts = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261201195600_case_law_calendar_counts",
      "migration.sql",
    ),
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      source.startsWith("CREATE FUNCTION") ||
      source.startsWith("CREATE TRIGGER") ||
      source.startsWith("REVOKE ALL ON FUNCTION") ||
      source.startsWith("GRANT EXECUTE ON FUNCTION") ||
      source.startsWith("INSERT INTO public.case_law_calendar_seed_state") ||
      source.startsWith("CREATE VIEW public.case_law_calendar_counts_live")
    );
  });
  // The reader's EXECUTE grants; its policies come from the schema and its
  // column grants from the public-law map.
  const readerGrants = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261209055549_case_law_calendar_reader_grant",
      "migration.sql",
    ),
  ).filter((statement) =>
    executableSql(statement).startsWith("GRANT EXECUTE ON FUNCTION"),
  );
  if (readerGrants.length !== 2) {
    panic("Expected the calendar reader's two EXECUTE grants");
  }
  for (const statement of [...statements, ...readerGrants]) {
    await db.execute(sql.raw(statement));
  }
  await installPopulationBacklogFunction(db);
  await db.execute(sql`SELECT public.seed_case_law_calendar_counts(128)`);
};

const installPopulationBacklogFunction = async (db: PgliteSchemaDb) => {
  const backlog = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261212020032_case_law_population_backlog_read",
      "migration.sql",
    ),
  ).filter((statement) => !executableSql(statement).startsWith("SET LOCAL"));
  if (backlog.length !== 3) {
    panic("Expected the backlog function, its PUBLIC revoke and its grant");
  }
  for (const statement of backlog) {
    await db.execute(sql.raw(statement));
  }
};

/** Scratch databases omit the projections that normally supply both queues. */
export const installPopulationBacklogRead = async (db: PgliteSchemaDb) => {
  for (const migration of [
    "20261101022151_case_law_population_counts",
    "20261201195600_case_law_calendar_counts",
  ]) {
    const queue = readMigrationStatements(
      nodePath.join(DRIZZLE_DIR, migration, "migration.sql"),
    ).filter((statement) =>
      /^(?:(?:CREATE|ALTER) TABLE public\.case_law_(?:population|calendar)_deltas\b|CREATE POLICY case_law_(?:population|calendar)_delta_owner_access\b)/u.test(
        executableSql(statement),
      ),
    );
    if (queue.length !== 4) {
      panic(
        `Expected the delta table, both RLS settings and owner policy in ${migration}`,
      );
    }
    for (const statement of queue) {
      await db.execute(sql.raw(statement));
    }
  }
  await installPopulationBacklogFunction(db);
};

/**
 * Install the trigger that writes every finding decision's history event, so
 * a writer that changes a decision in a test gets its history exactly as it
 * would in production.
 */
export const installPgliteFindingDecisionHistory = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  for (const folder of findingDecisionHistoryMigrations()) {
    await installPgliteMigration({
      db,
      migrationPath: findingDecisionHistoryMigrationPath(folder),
    });
  }
};

const CORPUS_INDEX_ROUTE_SEEDINGS_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261116160000_corpus_index_route_seedings",
  "migration.sql",
);

const CORPUS_INDEX_ROUTE_DATE_WALKS_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261218025112_corpus_index_route_date_walks",
  "migration.sql",
);

/**
 * Apply what schema push omits from the seeding tables: forced row security
 * and the status trigger that deletes a generation's seeding pass when it
 * leaves or re-enters the active set.
 */
export const installPgliteCorpusIndexSeedingLifecycle = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    CORPUS_INDEX_ROUTE_SEEDINGS_MIGRATION_PATH,
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      (source.startsWith("ALTER TABLE") &&
        source.endsWith("FORCE ROW LEVEL SECURITY;")) ||
      source.startsWith("CREATE FUNCTION") ||
      source.startsWith("REVOKE ALL ON FUNCTION") ||
      source.startsWith("CREATE TRIGGER")
    );
  });
  if (statements.length !== 5) {
    panic(
      `Corpus index seeding lifecycle migration statements changed: ${statements.length}`,
    );
  }
  // The date walks: forced row security, and the status trigger's function
  // replaced so it deletes them too.
  const dateWalkStatements = readMigrationStatements(
    CORPUS_INDEX_ROUTE_DATE_WALKS_MIGRATION_PATH,
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      (source.startsWith("ALTER TABLE") &&
        source.endsWith("FORCE ROW LEVEL SECURITY;")) ||
      source.startsWith("CREATE OR REPLACE FUNCTION") ||
      source.startsWith("REVOKE ALL ON FUNCTION")
    );
  });
  if (dateWalkStatements.length !== 3) {
    panic(
      `Corpus index date walk migration statements changed: ${dateWalkStatements.length}`,
    );
  }
  for (const statement of [...statements, ...dateWalkStatements]) {
    await db.execute(sql.raw(statement));
  }
};

const CORPUS_INDEX_GENERATION_RETIRE_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261117203000_corpus_index_generation_retire",
  "migration.sql",
);

const CORPUS_INDEX_RETIRE_KEYSET_PAGES_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261209113512_corpus_index_retire_keyset_pages",
  "migration.sql",
);

/** The functions the retired-history pages call (each created, revoked, granted). */
const RETIRED_HISTORY_PAGE_FUNCTIONS = [
  "purge_retired_corpus_index_generation_entities",
  "finish_retired_corpus_index_generation_entities",
  "purge_retired_corpus_index_generation_bookkeeping",
  "finish_retired_corpus_index_generation_history",
] as const;

/**
 * Apply what schema push omits from the retire migrations: the guard that
 * refuses every projection write to a retired generation, and the functions
 * the retired-history pages delete and finish through. The history delete
 * guard and the registry's terminal guard the retire migration also replaces
 * are not installed in tests (their triggers are allowlisted), so their new
 * bodies are left out.
 */
export const installPgliteCorpusIndexGenerationRetire = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    CORPUS_INDEX_GENERATION_RETIRE_MIGRATION_PATH,
  ).filter((statement) =>
    executableSql(statement).includes(
      "refuse_retired_corpus_index_projection_write",
    ),
  );
  if (statements.length !== 4) {
    panic(
      `Corpus index generation retire migration statements changed: ${statements.length}`,
    );
  }
  const pages = readMigrationStatements(
    CORPUS_INDEX_RETIRE_KEYSET_PAGES_MIGRATION_PATH,
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      !source.trimStart().startsWith("DROP") &&
      RETIRED_HISTORY_PAGE_FUNCTIONS.some((name) => source.includes(name))
    );
  });
  if (pages.length !== RETIRED_HISTORY_PAGE_FUNCTIONS.length * 3) {
    panic(
      `Corpus index retire keyset pages migration statements changed: ${pages.length}`,
    );
  }
  for (const statement of [...statements, ...pages]) {
    await db.execute(sql.raw(statement));
  }
};

const CORPUS_CHANGE_LOG_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261209122338_corpus_change_log",
  "migration.sql",
);

/**
 * Apply what schema push omits from the change-log migration: the route
 * guards (a route starts unproved and proves only forward), each a function
 * and a trigger, and the creator-open test the forward guard calls.
 */
export const installPgliteCorpusChangeLog = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    CORPUS_CHANGE_LOG_MIGRATION_PATH,
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      source.includes("corpus_generation_routes_start_unproved") ||
      source.includes("corpus_generation_routes_prove_forward") ||
      source.includes("corpus_generation_routes_creator_open")
    );
  });
  if (statements.length !== 5) {
    panic(
      `Corpus change log migration statements changed: ${statements.length}`,
    );
  }
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

const CORPUS_PROJECTION_INTENT_RETENTION_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261211221707_corpus_index_projection_intent_retention",
  "migration.sql",
);

/**
 * Apply what schema push omits from the intent retention migration: the
 * revision bump that skips cancelled intents (the build installs the bump
 * already) and the page function the retention walk deletes through, with
 * its grants. The history delete guard stays out, like its triggers: suites
 * that need it replay the projection migrations, which create it.
 */
export const installPgliteCorpusProjectionIntentRetention = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const statements = readMigrationStatements(
    CORPUS_PROJECTION_INTENT_RETENTION_MIGRATION_PATH,
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      !source.startsWith("SET LOCAL") &&
      !source.includes('"guard_corpus_index_projection_history_delete"')
    );
  });
  if (statements.length !== 4) {
    panic(
      `Corpus projection intent retention migration statements changed: ${statements.length}`,
    );
  }
  for (const statement of statements) {
    await db.execute(sql.raw(statement));
  }
};

const CASE_LAW_REREAD_RUNS_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261226150816_case_law_reread_runs",
  "migration.sql",
);

const CASE_LAW_REREAD_PRIOR_KEYS_MIGRATION_PATH = nodePath.join(
  DRIZZLE_DIR,
  "20261226223220_case_law_reread_prior_keys",
  "migration.sql",
);

/**
 * Install the seal, prior-state mark, and decision-mark clearing triggers for
 * `case_law_reread_runs` and `case_law_reread_items` in the PGlite test
 * database so tests enforce the same trigger invariants as Postgres migrations.
 */
export const installPgliteCaseLawRereadTriggers = async (
  db: PgliteSchemaDb,
): Promise<void> => {
  const initial = readMigrationStatements(
    CASE_LAW_REREAD_RUNS_MIGRATION_PATH,
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      source.startsWith("CREATE FUNCTION ") ||
      source.startsWith("REVOKE ALL ON FUNCTION ") ||
      source.startsWith("CREATE TRIGGER ")
    );
  });
  if (initial.length !== 14) {
    panic(
      `Case-law reread migration trigger statements changed: ${initial.length}`,
    );
  }
  const updates = readMigrationStatements(
    CASE_LAW_REREAD_PRIOR_KEYS_MIGRATION_PATH,
  ).filter((statement) => {
    const source = executableSql(statement);
    return (
      source.startsWith("CREATE OR REPLACE FUNCTION ") ||
      source.startsWith("DROP TRIGGER ") ||
      source.startsWith("REVOKE ALL ON FUNCTION ") ||
      source.startsWith("CREATE TRIGGER ")
    );
  });
  if (updates.length !== 9) {
    panic(
      `Case-law reread prior-keys migration trigger statements changed: ${updates.length}`,
    );
  }
  const ledger = readMigrationStatements(
    nodePath.join(
      DRIZZLE_DIR,
      "20261227030606_case_law_reread_ledger",
      "migration.sql",
    ),
  ).filter((statement) => /^(CREATE|REVOKE) /u.test(executableSql(statement)));
  for (const statement of [...initial, ...updates, ...ledger]) {
    await db.execute(sql.raw(statement));
  }
};
