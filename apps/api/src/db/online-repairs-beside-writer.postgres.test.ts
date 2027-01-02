import { panic, Result } from "better-result";
import type { ReservedSQL, SQL } from "bun";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { getColumns, getTableName } from "drizzle-orm";
import type { Column, InferInsertModel } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import path from "node:path";

import { TimeoutError, withTimeout } from "@stll/concurrency/with-timeout";
import { defaultConfig } from "@stll/db-load-gate/health";
import { rejectionCause } from "@stll/errors/rejection-cause";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { rejectionOf } from "@stll/property-testing/rejection";
import { systemClock } from "@stll/test-kit";

import {
  bilingualTranslationRows,
  caseLawBulkLoadExceptions,
  caseLawBulkLoadShards,
  caseLawCitationResolutionCensus,
  caseLawCorpusPackRefs,
  caseLawDecisionIdentifiers,
  caseLawIndexJobs,
  caseLawMatterLinks,
  caseLawReconciliationItems,
  caseLawRereadItems,
  caseLawRereadRuns,
  chatLocalRunStepContents,
  chatRunLogs,
  chatThreadShares,
  correspondenceDropLogs,
  flowRunSteps,
  legislationAmendments,
  legislationIndexJobs,
  libraryCitationOccurrences,
  sellerProfiles,
  templateVersions,
  workObligations,
} from "@/api/db/schema";
import { INVOICE_NUMBER_DUPLICATE_REPAIR } from "@/api/lib/billing/invoice-number-duplicates";
import { toSafeId } from "@/api/lib/branded-types";
import {
  getPgErrorCode,
  isPgConstraintError,
  PG_ERROR,
} from "@/api/lib/pg-error";
import { buildBetterAuthOAuthResources } from "@/api/mcp/resource-policy-contract";

import { contendSession } from "../../../../scripts/migration-rehearsal-contender";
import type { WriterEvent } from "../../../../scripts/migration-rehearsal-writer-gap";
import {
  judgeWriterGap,
  writerGapReport,
} from "../../../../scripts/migration-rehearsal-writer-gap";
import { CASE_LAW_FILING_YEAR_FUNCTION_SIGNATURE } from "../lib/case-law/coverage-index";
import { withGatedTestClients } from "../tests/gated-test-database";
import { waitForBlockedPid } from "../tests/helpers/wait-for-blocked-pid";
import { EARLIER_NOT_VALID_CONSTRAINTS } from "./earlier-not-valid-constraint-validation";
import type { EarlierNotValidConstraintTable } from "./earlier-not-valid-constraint-validation";
import { FUNCTION_DEPENDENT_INDEX_REINDEXES } from "./function-dependent-index-reindex";
import { createLibraryUsageAllTimeCarry } from "./library-usage-all-time-carry";
import {
  LIBRARY_USAGE_ORGANIZATION_KEY_REPAIRS,
  LIBRARY_USAGE_ORGANIZATION_KEYS,
} from "./library-usage-org-keys";
import { DEFAULT_LOCK_RETRY_RUNTIME } from "./lock-retry-ladder";
import { runMigrationsUntilSettled } from "./migration-runner";
import {
  createUngatedTableGateForTests,
  OnlineConstraintViolatedError,
  validateConstraint,
} from "./online-ddl";
import type { OnlineIndexGateOptions } from "./online-index-gate";
import type {
  OnlineMigrationConnection,
  OnlineRepair,
} from "./online-migration-connection";
import {
  ensureOnlineIndexValid,
  ONLINE_CONSTRAINT_VALIDATIONS,
  ONLINE_MIGRATION_REPAIRS,
  runOnlineMigrations,
} from "./online-migrations";
import unseeded from "./online-repairs-unseeded.json";
import {
  INVOICE_SELLER_NUMBER_UNIQUE_INDEXES,
  ONLINE_UNIQUE_INDEX_NAMES,
} from "./online-unique-indexes";
import { INGESTION_ROLE_NAME } from "./role-names";
import { terminateReserved } from "./sql-close";

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const templateDatabase = process.env["STELLA_TEST_TEMPLATE_DATABASE"];
const DEADLINE_MS = 30_000;
const GAP_BUDGET_SECONDS = 2;
const WRITER_HOLD_MS = 10;
const POSTGRES_IDENTIFIER_MAX_BYTES = 63;
const ID = "00000000-0000-4000-8000-000000000001";
const ID_2 = "00000000-0000-4000-8000-000000000002";
const ID_3 = "00000000-0000-4000-8000-000000000003";
const WORKSPACE_ID = "00000000-0000-4000-8000-000000000010";
const CONTACT_ID = "00000000-0000-4000-8000-000000000011";
const ENTITY_ID = "00000000-0000-4000-8000-000000000012";
const FIXTURE_ORGANIZATION =
  "INSERT INTO organization (id, name, slug, created_at) VALUES ('org', 'Org', 'org', now())";
const FIXTURE_USER = `INSERT INTO "user" (id, name, email) VALUES ('user', 'User', 'user@example.invalid')`;
const FIXTURE_WORKSPACE = `INSERT INTO workspaces (id, organization_id, name, reference) VALUES ('${WORKSPACE_ID}', 'org', 'Matter', 'M-1')`;
const FIXTURE_MEMBER = `INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('member', 'org', 'user', 'owner', now())`;
const FIXTURE_SESSION = `INSERT INTO "session" (id, token, user_id, expires_at, updated_at) VALUES ('session', 'session-token', 'user', now() + interval '1 day', now())`;
const FIXTURE_CHAT_THREAD = `INSERT INTO chat_threads (id, user_id, title, organization_id) VALUES ('${ID}', 'user', 'Thread', 'org')`;
/** A current-format message on the fixture thread. */
const FIXTURE_CHAT_MESSAGE = `INSERT INTO chat_messages (id, thread_id, user_id, role, content) VALUES ('${ID_2}', '${ID}', 'user', 'user', '{"version":3,"data":[{"type":"text","text":"Message"}]}'::jsonb)`;
/** A comment on the fixture message. */
const FIXTURE_THREAD_COMMENT = `INSERT INTO comments (id, thread_id, message_id, author_id, body, entity_feature_gate) VALUES ('${ID_3}', '${ID}', '${ID_2}', 'user', 'Checked', 'open')`;
const FIXTURE_CASE_LAW_SOURCE = `INSERT INTO case_law_sources (id, adapter_key, name) VALUES ('${ID}', 'cz-regional', 'Source')`;
/** A decision of the fixture source. */
const FIXTURE_CASE_LAW_DECISION = `INSERT INTO case_law_decisions (id, source_id, case_number, court, country, language) VALUES ('${ID_2}', '${ID}', '1', 'Court', 'CZE', 'cs')`;
const FIXTURE_LEGISLATION_DOCUMENT = `INSERT INTO legislation_documents (id, source_id, eli, title, country, language) VALUES ('${ID_2}', '${ID_3}', 'eli/fixture', 'Statute', 'CZE', 'cs')`;
const PLAYBOOK_UPDATE_AUDIT_LOG = `INSERT INTO audit_logs (id, organization_id, user_id, action, resource_type, resource_id) VALUES ('${ID_2}', 'org', 'user', 'update', 'playbook', '${ID}')`;
const PAUSED_INGESTION_EVENT = `INSERT INTO case_law_ingestion_events (id, source_id, status, pause_reason, duration_ms, started_at) VALUES ('${ID}', '${ID}', 'paused', 'load_governor_yield', 1, now())`;
const KEPT_DRAFT_INSERT = `INSERT INTO desktop_edit_sessions (id, workspace_id, property_id, created_by, status, close_reason, file_type, file_name, checkpoint_file_id, session_token_hash, token_expires_at, closed_at, entity_feature_gate) VALUES ('${ID}', '${WORKSPACE_ID}', '${ID_2}', 'user', 'revoked', 'document_deleted', 'docx', 'Agreement.docx', '${ID_3}', 'fixture', now(), now(), 'open')`;
const RATE_ENTRY_INSERT = `INSERT INTO rate_entries (id, workspace_id, rate_table_id, hourly_rate, effective_from, activity_code_id) VALUES ('${ID}', '${WORKSPACE_ID}', '${ID_2}', 100, '2026-09-30', '${ID_3}')`;
const USAGE_EVENT_INSERT = `INSERT INTO usage_events (id, organization_id, user_id, period_start, period_end, action_type, model_role, units_consumed, service_tier) VALUES ('${ID}', 'org', 'user', '2026-09-01', '2026-10-01', 'chat', 'chat', 1, 'standard')`;
/** The fixture organization's issuer profile, every required column set. */
const FIXTURE_SELLER_PROFILE = {
  id: toSafeId<"sellerProfile">(ID),
  organizationId: toSafeId<"organization">("org"),
  legalName: "Example Law Office",
  defaultCurrency: "EUR",
} satisfies InferInsertModel<typeof sellerProfiles>;
const FIXTURE_CONTACT = `INSERT INTO contacts (id, organization_id, type, display_name) VALUES ('${CONTACT_ID}', 'org', 'organization', 'Client')`;
const FIXTURE_ENTITY = `INSERT INTO entities (id, workspace_id, name, entity_feature_gate) VALUES ('${ENTITY_ID}', '${WORKSPACE_ID}', 'Source', 'open')`;
/** A draft invoice billed to the fixture client, outside any matter. */
const FIXTURE_CLIENT_INVOICE = `INSERT INTO invoices (id, organization_id, client_id, invoice_number, invoice_date, currency, status) VALUES ('${ID}', 'org', '${CONTACT_ID}', 'INV-1', '2026-09-30', 'EUR', 'draft')`;
/** A draft invoice on the fixture matter. */
const FIXTURE_INVOICE = `INSERT INTO invoices (id, organization_id, workspace_id, invoice_number, invoice_date, currency, status) VALUES ('${ID}', 'org', '${WORKSPACE_ID}', 'INV-1', '2026-09-30', 'EUR', 'draft')`;
const TIME_ENTRY_INSERT = `INSERT INTO time_entries (id, organization_id, workspace_id, date_worked, timezone_id, duration_minutes, billed_minutes, rate_at_entry, currency, narrative) VALUES ('${ID}', 'org', '${WORKSPACE_ID}', '2026-09-30', 'Europe/Prague', 60, 60, 100, 'EUR', 'Work')`;
const EXPENSE_INSERT = `INSERT INTO expenses (id, organization_id, workspace_id, matter_id, date_incurred, amount, currency, category, description) VALUES ('${ID}', 'org', '${WORKSPACE_ID}', '${ID_2}', '2026-09-30', 100, 'EUR', 'other', 'Expense')`;
const INVOICE_LINE_INSERT = `INSERT INTO invoice_lines (id, organization_id, workspace_id, invoice_id, position, description, quantity, unit_price, vat_rate_bps, vat_treatment, net_amount, vat_amount, gross_amount, source) VALUES ('${ID_2}', 'org', '${WORKSPACE_ID}', '${ID}', 0, 'Line', 1, 100, 0, 'exempt', 100, 0, 100, 'manual')`;
/** A manual line and a line crediting it in full, on the same fixture invoice. */
const CREDITED_INVOICE_LINES_INSERT = `INSERT INTO invoice_lines (id, organization_id, workspace_id, invoice_id, position, description, quantity, unit_price, vat_rate_bps, vat_treatment, net_amount, vat_amount, gross_amount, source, credited_line_id) VALUES ('${ID_2}', 'org', '${WORKSPACE_ID}', '${ID}', 0, 'Line', 1, 100, 0, 'exempt', 100, 0, 100, 'manual', NULL), ('${ID_3}', 'org', '${WORKSPACE_ID}', '${ID}', 1, 'Line', 1, 100, 0, 'exempt', -100, 0, -100, 'credited_line', '${ID_2}')`;
const AMOUNT_CREDIT_INVOICE_LINES_INSERT = `INSERT INTO invoice_lines (id, organization_id, workspace_id, invoice_id, position, description, quantity, unit_price, vat_rate_bps, vat_treatment, net_amount, vat_amount, gross_amount, source, amount_credited_line_id) VALUES ('${ID_2}', 'org', '${WORKSPACE_ID}', '${ID}', 0, 'Line', 1, 100, 0, 'exempt', 100, 0, 100, 'manual', NULL), ('${ID_3}', 'org', '${WORKSPACE_ID}', '${ID}', 1, 'Line', 1, 40, 0, 'exempt', -40, 0, -40, 'manual', '${ID_2}')`;
/** Columns every delivered email row shares. */
const EMAIL_COLUMNS = `id, organization_id, workspace_id, direction, channel, intake, authenticated_sender_address, content_hash, dedup_key, sender, recipients_to, recipients_cc, subject, received_at, "references", body_text, spf, dkim, dmarc, entity_feature_gate`;
const EMAIL_VALUES = `'${ID}', 'org', '${WORKSPACE_ID}', 'in', 'email', 'direct', 'sender@example.invalid', repeat('a', 64), repeat('b', 64), '{}', '[]', '[]', 'Subject', now(), '[]', 'Body', 'pass', 'pass', 'pass', 'open'`;
const CORRESPONDENCE_EMAIL = `INSERT INTO correspondence (${EMAIL_COLUMNS}) VALUES (${EMAIL_VALUES})`;
/** An uploaded data-box message; its source entity is the fixture entity. */
const CORRESPONDENCE_DATA_BOX = `INSERT INTO correspondence (id, organization_id, workspace_id, channel, source, source_entity_id, message_id, original_signature, data_box_envelope, content_hash, dedup_key, sender, recipients_to, recipients_cc, subject, received_at, "references", body_text, entity_feature_gate) VALUES ('${ID}', 'org', '${WORKSPACE_ID}', 'data_box', 'upload', '${ENTITY_ID}', 'message', '{"status":"unverified"}', '{"messageId":"message"}', repeat('a', 64), repeat('b', 64), '{}', '[]', '[]', 'Subject', now(), '[]', 'Body', 'open')`;
/** A synced SharePoint link of the fixture entity, checked by the fixture user. */
const SHAREPOINT_FILE_LINK_INSERT = `INSERT INTO sharepoint_file_links (id, organization_id, workspace_id, entity_id, drive_id, item_id, web_url, remote_etag, remote_content_hash, mode, sync_user_id, next_check_at, entity_feature_gate) VALUES ('${ID}', 'org', '${WORKSPACE_ID}', '${ENTITY_ID}', 'drive', 'item', 'https://example.sharepoint.com/file', 'etag', repeat('c', 64), 'synced', 'user', '2026-12-09T00:00:00Z', 'open')`;
/** A started create of the fixture entity as a new SharePoint file. */
const SHAREPOINT_CREATE_ATTEMPT_INSERT = `INSERT INTO sharepoint_push_attempts (id, organization_id, workspace_id, kind, entity_id, entity_version_id, drive_id, parent_item_id, file_name, content_hash, entity_feature_gate) VALUES ('${ID}', 'org', '${WORKSPACE_ID}', 'create', '${ENTITY_ID}', '${ID_2}', 'drive', 'folder', 'Brief.docx', repeat('d', 64), 'open')`;
/** An uploaded certified email; its source entity is the fixture entity. */
const CORRESPONDENCE_PEC = `INSERT INTO correspondence (id, organization_id, workspace_id, direction, channel, source, source_entity_id, original_signature, certified_email_envelope, content_hash, dedup_key, sender, recipients_to, recipients_cc, subject, received_at, "references", body_text, entity_feature_gate) VALUES ('${ID}', 'org', '${WORKSPACE_ID}', 'in', 'pec', 'upload', '${ENTITY_ID}', '{"status":"unverified"}', '{"system":"pec"}', repeat('a', 64), repeat('b', 64), '{}', '[]', '[]', 'Subject', now(), '[]', 'Body', 'open')`;
/** A chat turn its owner handed over, waiting for another task to adopt it. */
const HANDED_OVER_CHAT_TURN = `INSERT INTO chat_turns (id, organization_id, user_id, thread_id, user_message_id, ordinal, status, assistant_message_id, lease_expires_at) VALUES ('${ID}', 'org', 'user', '${ID_2}', '${ID_3}', 1, 'handed-over', '${ENTITY_ID}', now() + interval '90 seconds')`;
/** A queued message that waited an hour for its sender's computer. */
const WAITED_QUEUED_MESSAGE = `INSERT INTO chat_queued_messages (id, organization_id, user_id, thread_id, position, request, computer_wait_started_at, computer_wait_ended_at) VALUES ('${ID}', 'org', 'user', '${ID_2}', 1, '{}', now() - interval '1 hour', now())`;
const EXTERNAL_REF_COLUMNS =
  "external_source, external_id, external_change_key, imported_at";
const EXTERNAL_REF_VALUES = "'fixture', 'external-1', 'change-1', now()";
const SITEMAP_ENROLLMENT = "case-law-sitemap-packing-enrollment";
const SITEMAP_RANGE_ENROLLMENT = "case-law-sitemap-range-enrollment";
/** One listed whole month, as the refresh writes it. */
const SITEMAP_SHARD_INSERT =
  "INSERT INTO case_law_sitemap_shards (country, year, month, bucket, total, last_modified_at) VALUES ('CZE', '2026', '09', 'all', 1, now())";
/** A Czech VAT number in the legacy tax_id column; synthetic. */
const VAT_ID = "CZ12345678";
/** An offline revision committed with the fault its record stores. */
const OFFLINE_COMMITTED_INTENT_INSERT = `INSERT INTO corpus_index_projection_intents (id, family, generation, entity_id, epoch, fingerprint, index_id, status, append_started_at, append_committed_at, append_publish_barrier_at, append_delivery, append_request_id, append_request_revision_count, expected_document_count, append_fault) VALUES ('${ID}', 'case_law', 'case_law_v1', '${ID_2}', 1, repeat('a', 64), 'i', 'append_committed', now(), now(), now(), 'offline_indexer', '${ID_3}', 1, 1, 'none')`;
/** A projection state blocked under the failure kind the replaced check admits. */
const BLOCKED_PROJECTION_STATE_INSERT = `INSERT INTO corpus_index_projection_states (family, generation, entity_id, desired_action, desired_epoch, desired_fingerprint, desired_index_id, work_status, failure_attempts, last_failure_kind, last_failure_message) VALUES ('case_law', 'case_law_v1', '${ID_2}', 'upsert', 1, repeat('a', 64), 'i', 'blocked', 1, 'document_language_undeclared', 'fixture')`;
/** A citation-form rule already holding its typed kind and neutral polarity. */
const POLARITY_FORM_RULE_INSERT = `INSERT INTO case_law_polarity_rules (id, pattern, polarity, language, kind) VALUES ('${ID}', 'fixture', 'neutral', 'cs', 'form')`;
/** A citation carrying every classifier provenance column at a valid value. */
const CLASSIFIED_CITATION_INSERT = `INSERT INTO case_law_citations (id, citing_decision_id, citation_text, polarity_source, polarity_evidence_windows, polarity_confidence, cited_part) VALUES ('${ID}', '${ID_2}', '1 Test 1/2026', 'rule', '[{"start":0,"end":5}]'::jsonb, 0.5, 'majority')`;
const DOCX_SUGGESTION_INSERT = `INSERT INTO docx_suggestions (id, workspace_id, entity_id, op_payload, severity, area, entity_feature_gate) VALUES ('${ID}', '${WORKSPACE_ID}', '${ENTITY_ID}', '{}', 'low', 'Fixture', 'open')`;

/** A pending comparison input: no claim, its declared checksum present. */
const FILE_COMPARISON_UPLOAD_INSERT = `INSERT INTO file_comparison_uploads (id, organization_id, user_id, kind, declared_name, declared_size, declared_sha256, expires_at) VALUES ('${ID}', 'org', 'user', 'input', 'smlouva.docx', 1, repeat('a', 64), now() + interval '1 hour')`;
/** An ephemeral-playbook review basis with no positions or references. */
const DOCUMENT_REVIEW_BASIS = JSON.stringify({
  playbook: {
    definitionId: null,
    versionId: null,
    provenance: "ephemeral",
    definitionSnapshot: {
      name: "Writer fixture",
      positions: { version: 3, items: [] },
    },
  },
  perspective: { type: "neutral" },
  references: [],
});
/** The organization file object the contending writer holds. */
const FILE_OBJECT_WRITER_KEY = "org/pending/writer";
const READER_ANNOTATION_INSERT = `INSERT INTO legal_reader_annotations (id, organization_id, user_id, target_type, target_id, kind, visibility, color, style, block_anchor_id, start_offset, end_offset, quote) VALUES ('${ID}', 'org', 'user', 'statute', '${ID_2}', 'highlight', 'private', 'yellow', 'highlight', 'p-1', 0, 5, 'words')`;

if (enabled && templateDatabase === undefined) {
  panic(
    "STELLA_TEST_TEMPLATE_DATABASE is required when the online-repairs PostgreSQL suite is enabled; run it through test:postgres",
  );
}

// timeout: Migrated scratch databases exercise a 30 s repair deadline and drain concurrent PostgreSQL writers before dropping the database.
setDefaultTimeout(120_000);

type RepairName = (typeof ONLINE_MIGRATION_REPAIRS)[number]["name"];
/** Every registered repair has a seed unless the shrink-only list names it. */
type SeededRepairName = Exclude<RepairName, keyof typeof unseeded.repairs>;
type RowSeed = {
  kind: "row-work";
  assertPending: (client: SQL, id: string) => Promise<void>;
  assertRepaired: (client: SQL, id: string) => Promise<void>;
  seed: (client: SQL) => Promise<void>;
  /**
   * The row the contending writer holds. `column` names a key other than `id`;
   * `organizationId` scopes a table forcing row security on its owner.
   */
  writerLock: {
    column?: string;
    id: string;
    organizationId?: string;
    role?: "stella";
    table: string;
  };
};
type NoRowSeed = {
  kind: "no-row-work";
  /** Rows the seed leaves in each table; one when absent. */
  rows?: number;
  seed: (client: SQL) => Promise<void>;
  snapshot: (client: SQL) => Promise<Record<string, string[]>>;
  tables: readonly string[];
};
type Seed = RowSeed | NoRowSeed;

const exec = async (client: SQL, statements: readonly string[]) => {
  for (const statement of statements) {
    await client.unsafe(statement);
  }
};

const invalidateConstraint = async (
  client: SQL,
  table: string,
  constraint: string,
  whileAbsent?: () => Promise<void>,
) => {
  const definition = await client<
    { definition: string }[]
  >`SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid = ${`public.${table}`}::regclass AND conname = ${constraint}`;
  const value = definition.at(0)?.definition;
  if (value === undefined) {
    panic(`Missing fixture constraint ${constraint}`);
  }
  await client.unsafe(
    `ALTER TABLE public."${table}" DROP CONSTRAINT "${constraint}"`,
  );
  await whileAbsent?.();
  await client.unsafe(
    `ALTER TABLE public."${table}" ADD CONSTRAINT "${constraint}" ${value} NOT VALID`,
  );
};

/**
 * Fixture rows skip referential and lifecycle checks through owner-level DDL
 * on the disposable scratch database, never a session role: every foreign key
 * on the seeded tables is dropped and their user triggers pause while the rows
 * are written. A constraint under repair is re-added by `invalidateConstraint`.
 */
const withoutFixtureGuards = async (
  client: SQL,
  tables: readonly string[],
  write: () => Promise<void>,
) => {
  for (const table of tables) {
    const foreignKeys = await client<{ name: string }[]>`
      SELECT conname AS name FROM pg_constraint
      WHERE conrelid = ${`public.${table}`}::regclass AND contype = 'f'`;
    for (const { name } of foreignKeys) {
      await client.unsafe(
        `ALTER TABLE public."${table}" DROP CONSTRAINT "${name}"`,
      );
    }
    await client.unsafe(`ALTER TABLE public."${table}" DISABLE TRIGGER USER`);
  }
  try {
    await write();
  } finally {
    for (const table of tables) {
      await client.unsafe(`ALTER TABLE public."${table}" ENABLE TRIGGER USER`);
    }
  }
};

const withFixtureAuthor = async <T>(
  client: SQL,
  work: (scoped: SQL) => Promise<T>,
) =>
  await client.begin(async (tx) => {
    await tx.unsafe("SET LOCAL ROLE stella");
    await tx.unsafe(
      `SELECT set_config('app.organization_id', 'org', true), set_config('app.user_id', 'user', true), set_config('app.workspace_ids', '{${WORKSPACE_ID}}', true), set_config('app.workspace_access_mode', 'membership', true)`,
    );
    return await work(tx);
  });

/** Rows only the ingestion role's policy admits, written and read as it. */
const withIngestionRole = async <T>(
  client: SQL,
  work: (ingestion: SQL) => Promise<T>,
) =>
  await client.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL ROLE ${INGESTION_ROLE_NAME}`);
    return await work(tx);
  });

type NoRowOptions = {
  /** Parents the validated foreign key must find, written before its rows. */
  parents?: (client: SQL) => Promise<void>;
  /** Rows the insert writes, when it writes more than one. */
  rows?: number;
} & (
  | {
      /** The table forces row security on its owner: use the application role. */
      scoped?: boolean;
      ingestion?: never;
    }
  | {
      /** The table forces row security and admits only the ingestion role. */
      ingestion: true;
      scoped?: never;
    }
);

type SeedInsert = string | ((writer: SQL) => Promise<unknown>);

/** Removes the source rows migrations seed, so a seed counts its own alone. */
const withoutMigratedSources = async (client: SQL) => {
  await client.unsafe("DELETE FROM case_law_sources");
};

const noRowSeed = (
  table: string,
  constraint: string,
  insert: SeedInsert,
  { parents, rows, scoped = false, ingestion }: NoRowOptions = {},
): NoRowSeed => {
  const inScope = async <T>(client: SQL, work: (reader: SQL) => Promise<T>) => {
    if (scoped) {
      return await withFixtureAuthor(client, work);
    }
    if (ingestion) {
      return await withIngestionRole(client, work);
    }
    return await work(client);
  };
  return {
    kind: "no-row-work",
    ...(rows === undefined ? {} : { rows }),
    tables: [table],
    snapshot: async (client) =>
      await inScope(client, async (reader) => snapshotRows(reader, [table])),
    seed: async (client) => {
      await parents?.(client);
      await invalidateConstraint(client, table, constraint, async () => {
        await withoutFixtureGuards(client, [table], async () => {
          await inScope(client, async (writer) => {
            await (typeof insert === "string"
              ? writer.unsafe(insert)
              : insert(writer));
          });
        });
      });
    },
  };
};

/**
 * A no-row seed whose row is typed by the table's insert shape: a required
 * column the table gains fails the typecheck here instead of the writer
 * seed's NOT NULL at run time. Written under the table's own column names.
 */
const typedNoRowSeed = <TTable extends PgTable>(
  table: TTable,
  constraint: string,
  row: InferInsertModel<TTable> & object,
  options?: NoRowOptions,
): NoRowSeed => {
  const columns: Record<string, Column> = getColumns(table);
  const record = Object.fromEntries(
    Object.entries(row).map(([key, value]) => {
      const column = columns[key];
      return column === undefined
        ? panic(`${getTableName(table)} has no column ${key}`)
        : [column.name, value];
    }),
  );
  return noRowSeed(
    getTableName(table),
    constraint,
    async (writer) => {
      await writer`INSERT INTO ${writer(getTableName(table))} ${writer(record)}`;
    },
    options,
  );
};

/** A shard a replace load has opened and counted. */
const bulkLoadShardSeed = (constraint: string) =>
  typedNoRowSeed(
    caseLawBulkLoadShards,
    constraint,
    {
      sourceId: toSafeId(ID),
      runId: "fixture-run",
      shardId: "fixture-shard",
      extract: "fixture-extract",
      part: "fixture-part",
      manifestSha256: "a".repeat(64),
      decisions: 3,
      quarantined: 0,
      nextRecord: 2,
      writes: "replace",
      replaced: 1,
      unchanged: 1,
    },
    {
      ingestion: true,
      parents: async (client) => {
        await exec(client, [FIXTURE_CASE_LAW_SOURCE]);
      },
    },
  );

const contactNoRowSeed = (constraint: string, insert?: string) =>
  noRowSeed(
    "contacts",
    constraint,
    insert ??
      `INSERT INTO contacts (id, organization_id, type, display_name) VALUES ('${ID}', 'org', 'person', 'Contact')`,
    { scoped: true },
  );

const withMatter = async (client: SQL) => {
  await exec(client, [FIXTURE_ORGANIZATION, FIXTURE_WORKSPACE]);
};

const withClient = async (client: SQL) => {
  await exec(client, [FIXTURE_ORGANIZATION]);
  await withFixtureAuthor(client, async (scoped) => {
    await scoped.unsafe(FIXTURE_CONTACT);
  });
};

/** An invoice the fixture author may reach: invoice lines' row policy reads it. */
const withInvoice = async (client: SQL) => {
  await exec(client, [
    FIXTURE_ORGANIZATION,
    FIXTURE_USER,
    FIXTURE_MEMBER,
    FIXTURE_WORKSPACE,
    FIXTURE_INVOICE,
  ]);
};

const withFixtureEntity = async (client: SQL) => {
  await withoutFixtureGuards(client, ["entities"], async () => {
    await client.unsafe(FIXTURE_ENTITY);
  });
};

/** The fixture entity and the member its synced link names. */
const withSyncedLinkParents = async (client: SQL) => {
  await exec(client, [FIXTURE_USER]);
  await withFixtureEntity(client);
};

const invoiceFkSeed = (constraint: string) =>
  noRowSeed("invoices", constraint, FIXTURE_INVOICE, { parents: withMatter });

const clientInvoiceSeed = (constraint: string) =>
  noRowSeed("invoices", constraint, FIXTURE_CLIENT_INVOICE, {
    parents: withClient,
  });

const invoiceLineSeed = (
  constraint: string,
  insert = INVOICE_LINE_INSERT,
  rows = 1,
) =>
  noRowSeed("invoice_lines", constraint, insert, {
    parents: withInvoice,
    scoped: true,
    rows,
  });

const timeEntryFkSeed = (constraint: string) =>
  noRowSeed("time_entries", constraint, TIME_ENTRY_INSERT, {
    parents: withMatter,
  });

const expenseFkSeed = (constraint: string) =>
  noRowSeed("expenses", constraint, EXPENSE_INSERT, { parents: withMatter });

const withLinkParents = async (client: SQL) => {
  await exec(client, [FIXTURE_ORGANIZATION, FIXTURE_USER, FIXTURE_WORKSPACE]);
  await withoutFixtureGuards(client, ["legislation_documents"], async () => {
    await client.unsafe(FIXTURE_LEGISLATION_DOCUMENT);
  });
};

/** A matter, its member and the decision a case-law link names. */
const withCaseLawLinkParents = async (client: SQL) => {
  await exec(client, [
    FIXTURE_ORGANIZATION,
    FIXTURE_USER,
    FIXTURE_WORKSPACE,
    FIXTURE_CASE_LAW_SOURCE,
    FIXTURE_CASE_LAW_DECISION,
  ]);
};

const legislationLinkSeed = (constraint: string) =>
  noRowSeed(
    "legislation_matter_links",
    constraint,
    `INSERT INTO legislation_matter_links (id, document_id, statute_id, provision_id, applied_version, jurisdiction, workspace_id, linked_by) VALUES ('${ID}', '${ID_2}', 'statute', 'provision', '2026-09-30', 'CZE', '${WORKSPACE_ID}', 'user')`,
    { parents: withLinkParents },
  );

const correspondenceSeed = (constraint: string, insert: string) =>
  noRowSeed("correspondence", constraint, insert, { scoped: true });

/** A client card validated against its contact. */
const clientCardSeed = (constraint: string) =>
  noRowSeed(
    "rate_tables",
    constraint,
    `INSERT INTO rate_tables (id, organization_id, scope, client_id, name, currency) VALUES ('${ID}', 'org', 'client', '${CONTACT_ID}', 'Client card', 'CZK')`,
    { parents: withClient },
  );

const billingArrangementSeed = (constraint: string, insert: string) =>
  noRowSeed("billing_arrangements", constraint, insert, { scoped: true });

/** The row a repair owes, read by one predicate before and after it runs. */
const repairedWhen = (name: string, query: string, scoped = false) => {
  const read = async (client: SQL, id: string) => {
    const run = async (reader: SQL) =>
      await reader.unsafe<{ repaired: boolean }[]>(query, [id]);
    const rows = scoped
      ? await withFixtureAuthor(client, run)
      : await run(client);
    return rows.at(0)?.repaired;
  };
  return {
    assertPending: async (client: SQL, id: string) => {
      expect(await read(client, id), `${name} pending`).toBeFalse();
    },
    assertRepaired: async (client: SQL, id: string) => {
      expect(await read(client, id), name).toBeTrue();
    },
  };
};

const annotationNoRowSeed = (constraint: string): NoRowSeed => ({
  kind: "no-row-work",
  tables: ["legal_reader_annotations"],
  snapshot: async (client) =>
    await withFixtureAuthor(
      client,
      async (scoped) =>
        await snapshotRows(scoped, ["legal_reader_annotations"]),
    ),
  seed: async (client) => {
    await exec(client, [
      "INSERT INTO organization (id, name, slug, created_at) VALUES ('org', 'Org', 'org', now())",
      `INSERT INTO "user" (id, name, email) VALUES ('user', 'User', 'user@example.invalid')`,
    ]);
    await invalidateConstraint(
      client,
      "legal_reader_annotations",
      constraint,
      async () => {
        await withFixtureAuthor(client, async (scoped) => {
          await scoped.unsafe(READER_ANNOTATION_INSERT);
        });
      },
    );
  },
});

const skillBindingNoRowSeed = (constraint: string): NoRowSeed => ({
  kind: "no-row-work",
  tables: ["agent_skills"],
  snapshot: async (client) =>
    await withFixtureAuthor(
      client,
      async (scoped) => await snapshotRows(scoped, ["agent_skills"]),
    ),
  seed: async (client) => {
    await exec(client, [FIXTURE_ORGANIZATION, FIXTURE_USER, FIXTURE_MEMBER]);
    await invalidateConstraint(client, "agent_skills", constraint, async () => {
      await withFixtureAuthor(client, async (scoped) => {
        await scoped.unsafe(
          `INSERT INTO agent_skills (id, organization_id, user_id, scope, origin, slug, name, description, content_hash, body) VALUES ('${ID}', 'org', 'user', 'private', 'authored', 'fixture', 'Fixture', 'Fixture', repeat('a', 64), 'Fixture')`,
        );
      });
    });
  },
});

/**
 * A filing-year index rebuild changes no row: one decision gives every
 * dependent index an entry to rebuild beside the snapshot. The migrated
 * scratch database has already run the rebuild, so the seed clears its
 * checkpoint to leave it pending.
 */
const filingYearReindexSeed = (checkpoint: string): NoRowSeed => ({
  kind: "no-row-work",
  tables: ["case_law_decisions"],
  snapshot: async (client) =>
    await snapshotRows(client, ["case_law_decisions"]),
  seed: async (client) => {
    await client.unsafe(FIXTURE_CASE_LAW_SOURCE);
    await client.unsafe(
      `INSERT INTO case_law_decisions (id, source_id, case_number, court, country, language) VALUES ('${ID_2}', '${ID}', '21 Cdo 1234/2019', 'Court', 'CZE', 'cs')`,
    );
    await client.unsafe(
      "DELETE FROM public.database_backfill_states WHERE name = $1",
      [checkpoint],
    );
  },
});

/**
 * One usage count of the fixture item, in the shape the repair replaces: the
 * single-column reference in place of the one carrying the organization. The
 * repair installs the new reference and validates it without writing a row.
 */
const libraryUsageOrganizationKeySeed = (
  {
    foreignKey: { name: constraintName, column },
    index: { tableName: referencedTable },
    replaces: legacyConstraintName,
  }: (typeof LIBRARY_USAGE_ORGANIZATION_KEYS)[number],
  itemKind: "skill" | "style_set",
  writeItem: (client: SQL) => Promise<void>,
): NoRowSeed => ({
  kind: "no-row-work",
  tables: ["library_usage_items"],
  snapshot: async (client) =>
    await snapshotRows(client, ["library_usage_items"]),
  seed: async (client) => {
    await exec(client, [FIXTURE_ORGANIZATION, FIXTURE_USER, FIXTURE_MEMBER]);
    await writeItem(client);
    await exec(client, [
      `INSERT INTO library_usage_items (organization_id, item_kind, item_id, ${column}) VALUES ('org', '${itemKind}', '${ID}', '${ID}')`,
      `ALTER TABLE public.library_usage_items DROP CONSTRAINT ${constraintName}`,
      `ALTER TABLE public.library_usage_items ADD CONSTRAINT ${legacyConstraintName} FOREIGN KEY (${column}) REFERENCES public.${referencedTable} (id) ON DELETE CASCADE`,
    ]);
  },
});

const [SKILL_ORGANIZATION_KEY, STYLE_SET_ORGANIZATION_KEY] =
  LIBRARY_USAGE_ORGANIZATION_KEYS;

/** The statement `recordLibraryUses` runs for one skill use, without its
 *  events insert (that table is not part of this key). */
const COUNT_SKILL_USE = `INSERT INTO library_usage_items (organization_id, item_kind, item_id, skill_id, template_id, playbook_id, style_set_id, refresh_due_at)
  SELECT 'org', resolved.item_kind, resolved.item_id, resolved.skill_id, resolved.template_id, resolved.playbook_id, resolved.style_set_id, now()
  FROM (SELECT 'skill'::text AS item_kind, parent.id AS item_id, parent.id AS skill_id, NULL::uuid AS template_id, NULL::uuid AS playbook_id, NULL::uuid AS style_set_id
    FROM agent_skills parent WHERE parent.id = ANY(ARRAY['${ID}']::uuid[]) AND parent.organization_id = 'org') AS resolved
  ON CONFLICT (organization_id, item_kind, item_id) DO UPDATE
    SET refresh_due_at = LEAST(COALESCE(library_usage_items.refresh_due_at, excluded.refresh_due_at), excluded.refresh_due_at)
  RETURNING item_id`;

const FILING_YEAR_REINDEX_SEEDS = Object.fromEntries(
  FUNCTION_DEPENDENT_INDEX_REINDEXES.filter(
    ({ functionSignature }) =>
      functionSignature === CASE_LAW_FILING_YEAR_FUNCTION_SIGNATURE,
  ).map(({ name }) => [name, filingYearReindexSeed(name)]),
);

/**
 * One library item of each table, never edited and without a last editor:
 * its creator is the editor its backfill attributes. A playbook records no
 * creator, so its item carries an update event in the fixture user's name.
 */
const LIBRARY_ITEM_INSERTS = {
  templates: `INSERT INTO templates (id, organization_id, name, file_name, s3_key, size_bytes, created_by) VALUES ('${ID}', 'org', 'Template', 'template.docx', 'org/templates/template.docx', 1, 'user')`,
  clauses: `INSERT INTO clauses (id, organization_id, title, body, created_by) VALUES ('${ID}', 'org', 'Clause', '{"type":"doc","content":[]}'::jsonb, 'user')`,
  style_sets: `INSERT INTO style_sets (id, organization_id, name, file_name, s3_key, size_bytes, created_by) VALUES ('${ID}', 'org', 'House style', 'house.dotx', 'org/style-sets/house.dotx', 1, 'user')`,
  agent_skills: `INSERT INTO agent_skills (id, organization_id, user_id, scope, origin, slug, name, description, content_hash, body) VALUES ('${ID}', 'org', 'user', 'private', 'authored', 'fixture', 'Fixture', 'Fixture', repeat('a', 64), 'Fixture')`,
  playbook_definitions: `INSERT INTO playbook_definitions (id, organization_id, name, positions) VALUES ('${ID}', 'org', 'Playbook', '{"version":3,"items":[]}'::jsonb)`,
} as const;
type LibraryTableName = keyof typeof LIBRARY_ITEM_INSERTS;

const libraryEditorRow = async (
  client: SQL,
  table: LibraryTableName,
  id: string,
) =>
  (
    await client.unsafe<{ updatedBy: string | null }[]>(
      `SELECT updated_by AS "updatedBy" FROM public."${table}" WHERE id = $1`,
      [id],
    )
  ).at(0);

const libraryLastEditorSeed = (table: LibraryTableName): RowSeed => ({
  kind: "row-work",
  assertPending: async (client, id) => {
    expect((await libraryEditorRow(client, table, id))?.updatedBy).toBeNull();
  },
  assertRepaired: async (client, id) => {
    expect((await libraryEditorRow(client, table, id))?.updatedBy).toBe("user");
  },
  seed: async (client) => {
    await exec(client, [FIXTURE_ORGANIZATION, FIXTURE_USER]);
    await withoutFixtureGuards(client, [table, "audit_logs"], async () => {
      await client.unsafe(LIBRARY_ITEM_INSERTS[table]);
      if (table === "playbook_definitions") {
        await client.unsafe(PLAYBOOK_UPDATE_AUDIT_LOG);
      }
    });
  },
  writerLock: { id: ID, table },
});

const libraryLastEditorReferenceSeed = (table: LibraryTableName) =>
  noRowSeed(
    table,
    `${table}_updated_by_user_id_fk`,
    LIBRARY_ITEM_INSERTS[table],
    {
      parents: async (client) => {
        await exec(client, [FIXTURE_ORGANIZATION, FIXTURE_USER]);
      },
    },
  );

const LIBRARY_LAST_EDITOR_SEEDS = {
  clauses_body_updated_by_user_id_fk: noRowSeed(
    "clauses",
    "clauses_body_updated_by_user_id_fk",
    LIBRARY_ITEM_INSERTS.clauses,
    {
      parents: async (client) => {
        await exec(client, [FIXTURE_ORGANIZATION, FIXTURE_USER]);
      },
    },
  ),
  clause_versions_body_updated_by_user_id_fk: noRowSeed(
    "clause_versions",
    "clause_versions_body_updated_by_user_id_fk",
    `INSERT INTO clause_versions (id, organization_id, clause_id, version, body) VALUES ('${ID}', 'org', '${ID}', 1, '[]'::jsonb)`,
    {
      parents: async (client) => {
        await exec(client, [FIXTURE_ORGANIZATION, FIXTURE_USER]);
        await withoutFixtureGuards(client, ["clauses"], async () => {
          await client.unsafe(LIBRARY_ITEM_INSERTS.clauses);
        });
      },
    },
  ),
  "library-last-editor-templates": libraryLastEditorSeed("templates"),
  "library-last-editor-clauses": libraryLastEditorSeed("clauses"),
  "library-last-editor-style-sets": libraryLastEditorSeed("style_sets"),
  "library-last-editor-agent-skills": libraryLastEditorSeed("agent_skills"),
  "library-last-editor-playbook-definitions": libraryLastEditorSeed(
    "playbook_definitions",
  ),
  templates_updated_by_user_id_fk: libraryLastEditorReferenceSeed("templates"),
  clauses_updated_by_user_id_fk: libraryLastEditorReferenceSeed("clauses"),
  style_sets_updated_by_user_id_fk:
    libraryLastEditorReferenceSeed("style_sets"),
  agent_skills_updated_by_user_id_fk:
    libraryLastEditorReferenceSeed("agent_skills"),
  playbook_definitions_updated_by_user_id_fk: libraryLastEditorReferenceSeed(
    "playbook_definitions",
  ),
} as const;

const withFixtureUser = async (client: SQL) => {
  await exec(client, [FIXTURE_ORGANIZATION, FIXTURE_USER]);
};

const withFixtureMcpConnector = async (client: SQL) => {
  await exec(client, [
    FIXTURE_ORGANIZATION,
    FIXTURE_USER,
    `INSERT INTO mcp_connectors (id, slug, organization_id, display_name, description, url, auth_type) VALUES ('${ID_2}', 'fixture-connector', 'org', 'Fixture', 'Fixture connector', 'https://mcp.example.invalid/mcp', 'bearer')`,
  ]);
};

const withFixtureSession = async (client: SQL) => {
  await exec(client, [FIXTURE_USER, FIXTURE_SESSION]);
};

/** A message on the fixture user's thread. */
const withFixtureMessage = async (client: SQL) => {
  await exec(client, [
    FIXTURE_ORGANIZATION,
    FIXTURE_USER,
    FIXTURE_CHAT_THREAD,
    FIXTURE_CHAT_MESSAGE,
  ]);
};

/** A version of the fixture entity and a field on it. */
const withFixtureField = async (client: SQL) => {
  await withoutFixtureGuards(
    client,
    ["entity_versions", "fields"],
    async () => {
      await exec(client, [
        `INSERT INTO entity_versions (id, workspace_id, entity_id, entity_feature_gate) VALUES ('${ID_2}', '${WORKSPACE_ID}', '${ENTITY_ID}', 'open')`,
        `INSERT INTO fields (id, workspace_id, property_id, entity_version_id, content, entity_feature_gate) VALUES ('${ID_3}', '${WORKSPACE_ID}', '${ID}', '${ID_2}', '{"type":"text","value":"Text"}', 'open')`,
      ]);
    },
  );
};

type EarlierNotValidRow = (constraint: string) => NoRowSeed;

const CARRIED_FROM_RUN_ID = "00000000-0000-4000-8000-000000000004";
const CARRIED_FROM_EVENT_ID = "00000000-0000-4000-8000-000000000005";

/** A time entry whose approver may be named; each seed adds its review state. */
const TIME_ENTRY_ROW_INSERT =
  "INSERT INTO time_entries (id, organization_id, workspace_id, date_worked, timezone_id, duration_minutes, billed_minutes, rate_at_entry, currency, narrative, approver_user_id";
const TIME_ENTRY_ROW_VALUES = `'${ID}', 'org', '${WORKSPACE_ID}', '2026-09-30', 'Europe/Prague', 60, 60, 100, 'EUR', 'Work', 'user'`;

/** A completed desktop run; each seed adds how its harness session ended. */
const FINISHED_DESKTOP_RUN_INSERT =
  "INSERT INTO desktop_runner_runs (run_id, user_id, organization_id, desktop_id, device_jkt, harness, harness_version, workspace_ids, state, outcome, lease_expires_at";
const FINISHED_DESKTOP_RUN_VALUES = `'${ID}', 'user', 'org', '${ID_2}', 'device', 'codex', '1.0.0', '{}', 'finished', 'completed', now() + interval '1 minute'`;

/**
 * One row per table that admits every constraint an earlier migration added
 * there NOT VALID; each constraint's seed writes it, after the parents the
 * table's validated foreign keys name.
 */
const EARLIER_NOT_VALID_ROWS = {
  audit_logs: (constraint) =>
    noRowSeed(
      "audit_logs",
      constraint,
      `INSERT INTO audit_logs (id, organization_id, user_id, action, resource_type, resource_id, activity_category) VALUES ('${ID_2}', 'org', 'user', 'update', 'playbook', '${ID}', 'documents')`,
    ),
  bilingual_translation_rows: (constraint) =>
    typedNoRowSeed(bilingualTranslationRows, constraint, {
      id: toSafeId(ID),
      organizationId: toSafeId("org"),
      workspaceId: toSafeId(WORKSPACE_ID),
      runId: toSafeId(ID_2),
      rowId: "row-1",
      ordinal: 0,
      kind: "table",
      inTable: true,
      tableLayout: "stacked",
      disposition: "translate",
      dispositionOrigin: "rule",
      sourceText: "Text",
    }),
  case_law_citation_resolution_census: (constraint) =>
    typedNoRowSeed(caseLawCitationResolutionCensus, constraint, {
      runId: toSafeId(ID),
      country: "CZE",
      court: "Court",
      kind: "rule",
      bucket: "unique-key",
    }),
  case_law_citations: (constraint) =>
    noRowSeed(
      "case_law_citations",
      constraint,
      `INSERT INTO case_law_citations (id, citing_decision_id, citation_text, polarity_source, polarity_evidence_windows, polarity_confidence, cited_part, cited_court_country, cited_decision_type_hint, cited_sheet_number, identifier_type, normalized_identifier_value, resolution_status, resolution_rule_id, cited_decision_id) VALUES ('${ID}', '${ID_2}', 'rozsudek 1 Test 1/2026-12', 'rule', '[{"start":0,"end":5}]'::jsonb, 0.5, 'majority', 'CZE', 'rozsudek', '12', 'case-number', '1 Test 1/2026', 'resolved', 'sheet-number', '${ID_3}')`,
    ),
  case_law_decision_identifiers: (constraint) =>
    typedNoRowSeed(caseLawDecisionIdentifiers, constraint, {
      decisionId: toSafeId(ID_2),
      type: "case-number",
      value: "21 Cdo 1234/2019",
      normalizedValue: "21 Cdo 1234/2019",
    }),
  // The derivation trigger pauses with the fixture guards: the state is set.
  case_law_decisions: (constraint) =>
    noRowSeed(
      "case_law_decisions",
      constraint,
      `INSERT INTO case_law_decisions (id, source_id, case_number, court, country, language, parsed_input_state) VALUES ('${ID_2}', '${ID}', '1', 'Court', 'CZE', 'cs', 'unparsed')`,
    ),
  // A matched attachment whose document body is stored.
  case_law_held_decision_attachments: (constraint) =>
    noRowSeed(
      "case_law_held_decision_attachments",
      constraint,
      `INSERT INTO case_law_held_decision_attachments (source_id, source_document_id, match_basis, source_hash, observed_at, observation_order, host_decision_id, match_evidence, document_part, document_body_s3_key, document_body_sha256) VALUES ('${ID}', 'document', 'ecli', repeat('a', 64), now(), 1, '${ID_2}', '{"status":"matched"}'::jsonb, '{}'::jsonb, 'held/document', repeat('b', 64))`,
      { ingestion: true },
    ),
  case_law_index_jobs: (constraint) =>
    typedNoRowSeed(caseLawIndexJobs, constraint, {
      id: toSafeId(ID),
      decisionId: toSafeId(ID_2),
      operation: "index",
      status: "succeeded",
    }),
  case_law_ingestion_events: (constraint) =>
    noRowSeed("case_law_ingestion_events", constraint, PAUSED_INGESTION_EVENT),
  case_law_ingestion_failure_evidence: (constraint) =>
    noRowSeed(
      "case_law_ingestion_failure_evidence",
      constraint,
      `INSERT INTO case_law_ingestion_failure_evidence (source_id, record_identity, identity_kind, source_document_id, payload_hash, observation_order, observed_at, payload, error_type, retry_class, retry_state, retry_hold_reason) VALUES ('${ID}', 'document', 'source-document', 'document', repeat('a', 64), 1, now(), 'payload', 'FixtureError', 'permanent', 'held', 'exhausted')`,
      { ingestion: true },
    ),
  case_law_sources: (constraint) =>
    noRowSeed("case_law_sources", constraint, FIXTURE_CASE_LAW_SOURCE, {
      parents: withoutMigratedSources,
    }),
  // Forced row security admits the owner; the application role writes none.
  chat_local_run_step_contents: (constraint) =>
    typedNoRowSeed(
      chatLocalRunStepContents,
      constraint,
      {
        threadId: ID,
        stepKey: "a".repeat(64),
        runId: ID_3,
        messageId: ID_2,
        kind: "command",
        outcome: "too_large",
        totalBytes: 1,
        storedBytes: 0,
      },
      { parents: withFixtureMessage },
    ),
  chat_messages: (constraint) =>
    noRowSeed("chat_messages", constraint, FIXTURE_CHAT_MESSAGE),
  chat_run_log_entries: (constraint) =>
    noRowSeed(
      "chat_run_log_entries",
      constraint,
      `INSERT INTO chat_run_log_entries (organization_id, run_id, seq, batch_id, batch_index, chunk, text_message_end_seq, text_boundary_initialization) VALUES ('org', 'run', 1, '${ID}', 0, '{"type":"TEXT_MESSAGE_START","messageId":"message"}', 2, 'recorded')`,
    ),
  chat_run_logs: (constraint) =>
    typedNoRowSeed(chatRunLogs, constraint, {
      organizationId: toSafeId("org"),
      runId: "run",
      turnId: toSafeId(ID),
    }),
  chat_thread_shares: (constraint) =>
    typedNoRowSeed(chatThreadShares, constraint, {
      id: toSafeId(ID),
      threadId: toSafeId(ID_2),
      organizationId: toSafeId("org"),
      targetKind: "member",
      userId: "reader",
      role: "cowork",
      invitedByUserId: "user",
    }),
  chat_threads: (constraint) =>
    noRowSeed(
      "chat_threads",
      constraint,
      `INSERT INTO chat_threads (id, user_id, title, organization_id, chat_cloud_approvals, generation_provenance) VALUES ('${ID}', 'user', 'Thread', 'org', 'ask', '{"version":1,"slots":{"title":{"type":"generated","generator":"fixture","decisionIds":["${ID_2}"],"coverage":"complete"}}}'::jsonb)`,
    ),
  contacts: (constraint) =>
    contactNoRowSeed(
      constraint,
      `INSERT INTO contacts (id, organization_id, type, display_name, date_of_birth_year, date_of_birth_month, date_of_birth_day, nationality_codes) VALUES ('${ID}', 'org', 'person', 'Contact', 1980, 2, 29, ARRAY['CZ', 'SK'])`,
    ),
  // A finished run ends either resumable or with its session lost.
  desktop_runner_runs: (constraint) =>
    noRowSeed(
      "desktop_runner_runs",
      constraint,
      constraint === "desktop_runner_runs_harness_session_lost_check"
        ? `${FINISHED_DESKTOP_RUN_INSERT}, harness_session_lost) VALUES (${FINISHED_DESKTOP_RUN_VALUES}, 'session_not_saved')`
        : `${FINISHED_DESKTOP_RUN_INSERT}, harness_session_id, harness_boundary) VALUES (${FINISHED_DESKTOP_RUN_VALUES}, 'session', 'turn')`,
    ),
  entities: (constraint) =>
    noRowSeed(
      "entities",
      constraint,
      `INSERT INTO entities (id, workspace_id, name, kind, list_item_type, entity_feature_gate) VALUES ('${ENTITY_ID}', '${WORKSPACE_ID}', 'Fact', 'task', 'fact', 'open')`,
    ),
  extracted_content: (constraint) =>
    noRowSeed(
      "extracted_content",
      constraint,
      `INSERT INTO extracted_content (entity_id, organization_id, workspace_id, source_entity_version_id, source_field_id, source_sha256_hex, ciphertext, iv, char_count, entity_feature_gate, ocr_run_id, ocr_processor_version, ocr_payload_ciphertext, ocr_payload_iv) VALUES ('${ENTITY_ID}', 'org', '${WORKSPACE_ID}', '${ID_2}', '${ID_3}', repeat('a', 64), decode('00', 'hex'), decode('00', 'hex'), 0, 'open', '${ID}', 1, decode('00', 'hex'), decode('00', 'hex'))`,
      { parents: withFixtureField },
    ),
  flow_run_steps: (constraint) =>
    typedNoRowSeed(
      flowRunSteps,
      constraint,
      {
        id: toSafeId(ID),
        workspaceId: toSafeId(WORKSPACE_ID),
        runId: toSafeId(ID_2),
        index: 0,
        kind: "review-gate",
        reviewTaskEntityId: toSafeId(ENTITY_ID),
        entityFeatureGate: "open",
      },
      { parents: withFixtureEntity },
    ),
  folio_collab_room_tokens: (constraint) =>
    noRowSeed(
      "folio_collab_room_tokens",
      constraint,
      `INSERT INTO folio_collab_room_tokens (id, room_id, workspace_id, user_id, source_session_id, token_hash, generation, permissions, expires_at, entity_feature_gate) VALUES ('${ID}', '${ID_2}', '${WORKSPACE_ID}', 'user', 'session', repeat('a', 64), 0, '{}', now() + interval '1 hour', 'open')`,
      { parents: withFixtureSession },
    ),
  hosted_checkout_claims: (constraint) =>
    noRowSeed(
      "hosted_checkout_claims",
      constraint,
      `INSERT INTO hosted_checkout_claims (organization_id, claim_id, hosted_session_id, hosted_checkout_url, expires_at) VALUES ('org', '${ID}', 'cs_fixture', 'https://checkout.example.invalid/cs_fixture', now() + interval '1 hour')`,
    ),
  invoice_lines: (constraint) => invoiceLineSeed(constraint),
  invoices: (constraint) => invoiceFkSeed(constraint),
  // An override carried from an earlier run's event.
  legal_list_claim_review_events: (constraint) =>
    noRowSeed(
      "legal_list_claim_review_events",
      constraint,
      `INSERT INTO legal_list_claim_review_events (id, workspace_id, run_id, claim_id, kind, payload, entity_feature_gate, carried_from_run_id, carried_from_event_id) VALUES ('${ID}', '${WORKSPACE_ID}', '${ID_2}', '${ID_3}', 'override', '{"kind":"override","reason":"Checked against the source"}', 'open', '${CARRIED_FROM_RUN_ID}', '${CARRIED_FROM_EVENT_ID}')`,
      { scoped: true },
    ),
  legislation_amendments: (constraint) =>
    typedNoRowSeed(
      legislationAmendments,
      constraint,
      {
        sourceId: toSafeId(ID),
        targetEli: "eli/target",
        language: "cs",
        publisherId: "publisher",
        amendingEli: "eli/amending",
        affectedAnchor: "par-1",
        changeKind: "changed",
        effectiveType: "date",
        effectiveDate: "2026-01-01",
        effectDetails: { type: "date", on: "2026-01-01" },
      },
      { ingestion: true },
    ),
  legislation_documents: (constraint) =>
    noRowSeed(
      "legislation_documents",
      constraint,
      FIXTURE_LEGISLATION_DOCUMENT,
    ),
  legislation_index_jobs: (constraint) =>
    typedNoRowSeed(legislationIndexJobs, constraint, {
      id: toSafeId(ID),
      documentId: toSafeId(ID_2),
      generation: "legislation_v1",
      operation: "index",
      status: "succeeded",
    }),
  // Beside the monitoring organization a migration writes.
  organization: (constraint) =>
    noRowSeed("organization", constraint, FIXTURE_ORGANIZATION, { rows: 2 }),
  organization_sso_policy: (constraint) =>
    noRowSeed(
      "organization_sso_policy",
      constraint,
      `INSERT INTO organization_sso_policy (organization_id, requirement, provisioning_mode, seat_limit) VALUES ('org', 'optional', 'admin_approval', 5)`,
    ),
  playbook_definitions: (constraint) =>
    noRowSeed(
      "playbook_definitions",
      constraint,
      `INSERT INTO playbook_definitions (id, organization_id, name, positions, approved_at, approved_by) VALUES ('${ID}', 'org', 'Playbook', '{"version":3,"items":[]}'::jsonb, now(), 'user')`,
      { parents: withFixtureUser },
    ),
  rate_entries: (constraint) =>
    noRowSeed(
      "rate_entries",
      constraint,
      `INSERT INTO rate_entries (id, workspace_id, rate_table_id, hourly_rate, effective_from, activity_code_id, role) VALUES ('${ID}', '${WORKSPACE_ID}', '${ID_2}', 100, '2026-09-30', '${ID_3}', 'member')`,
    ),
  report_exports: (constraint) =>
    noRowSeed(
      "report_exports",
      constraint,
      `INSERT INTO report_exports (id, workspace_id, template_ref, layout, mode, result_field_id, entity_feature_gate) VALUES ('${ID}', '${WORKSPACE_ID}', '{}', '{}', 'workspace', '${ID_3}', 'open')`,
      { parents: withFixtureField },
    ),
  scheduler_jobs: (constraint) =>
    noRowSeed(
      "scheduler_jobs",
      constraint,
      `INSERT INTO scheduler_jobs (id, task, schedule, next_run_at, paused_by, paused_since, paused_until, pause_reason, consecutive_statement_timeouts, parked_reason, parked_release) VALUES ('fixture.hourly', 'fixture', '{"type":"interval","everyMs":3600000}', now(), 'operator', now(), now() + interval '1 day', 'Paused for maintenance', 3, 'statement-timeout', 'v1.0.0')`,
    ),
  session: (constraint) => noRowSeed("session", constraint, FIXTURE_SESSION),
  sso_provider: (constraint) =>
    noRowSeed(
      "sso_provider",
      constraint,
      `INSERT INTO sso_provider (id, provider_id, organization_id, issuer, domain, oidc_config) VALUES ('provider', 'sso_fixture', 'org', 'https://idp.example.invalid', 'example.invalid', 'sealed')`,
    ),
  style_sets: (constraint) =>
    noRowSeed("style_sets", constraint, LIBRARY_ITEM_INSERTS.style_sets),
  template_versions: (constraint) =>
    typedNoRowSeed(templateVersions, constraint, {
      id: toSafeId(ID_2),
      organizationId: toSafeId("org"),
      templateId: toSafeId(ID),
      version: 1,
      s3Key: "org/templates/template-v1.docx",
      createdBy: "user",
    }),
  templates: (constraint) =>
    noRowSeed("templates", constraint, LIBRARY_ITEM_INSERTS.templates),
  // An approved entry, or for the return rule one returned to its author.
  time_entries: (constraint) =>
    noRowSeed(
      "time_entries",
      constraint,
      constraint === "time_entries_return_metadata_check"
        ? `${TIME_ENTRY_ROW_INSERT}, status, returned_by_user_id, returned_at, return_comment) VALUES (${TIME_ENTRY_ROW_VALUES}, 'draft', 'user', now(), 'Name the hearing')`
        : `${TIME_ENTRY_ROW_INSERT}, status, approved_by_user_id, approved_at) VALUES (${TIME_ENTRY_ROW_VALUES}, 'approved', 'user', now())`,
      { parents: withFixtureUser },
    ),
  usage_events: (constraint) =>
    noRowSeed(
      "usage_events",
      constraint,
      `INSERT INTO usage_events (id, organization_id, user_id, period_start, period_end, action_type, model_role, units_consumed, service_tier, action_kind, logical_phase_id) VALUES ('${ID}', 'org', 'user', '2026-09-01', '2026-10-01', 'chat', 'chat', 1, 'standard', 'chat.send', '${ID_3}')`,
    ),
  work_obligations: (constraint) =>
    typedNoRowSeed(workObligations, constraint, {
      entityId: toSafeId(ENTITY_ID),
      workspaceId: toSafeId(WORKSPACE_ID),
      entityFeatureGate: "open",
    }),
} satisfies Record<EarlierNotValidConstraintTable, EarlierNotValidRow>;

const earlierNotValidRows: Readonly<Record<string, EarlierNotValidRow>> =
  EARLIER_NOT_VALID_ROWS;

const EARLIER_NOT_VALID_SEEDS = Object.fromEntries(
  EARLIER_NOT_VALID_CONSTRAINTS.map(({ tableName, constraintName }) => {
    const row =
      earlierNotValidRows[tableName] ??
      panic(`No earlier NOT VALID row for ${tableName}`);
    return [constraintName, row(constraintName)];
  }),
);

const signalSeed = (constraint: string) =>
  noRowSeed(
    "signals",
    constraint,
    `INSERT INTO signals (id, organization_id, kind, origin, scout_key, severity, title, summary, subject, evidence, suggestions, dedupe_key) VALUES ('${ID}', 'org', 'request.submitted', 'manual', 'fixture', 'info', 'Signal', 'Summary', '{}', '{}', '[]', 'fixture')`,
  );
const proposalSeed = (constraint: string) =>
  noRowSeed(
    "agent_skill_proposals",
    constraint,
    `INSERT INTO agent_skill_proposals (id, organization_id, skill_id, base_revision_id, body, author_id)
 VALUES ('${ID_2}', 'org', '${ID}', (SELECT id FROM agent_skill_revisions WHERE skill_id = '${ID}' ORDER BY revision_number DESC LIMIT 1), 'Fixture', 'user')`,
    {
      scoped: true,
      parents: async (client) => {
        await exec(client, [
          FIXTURE_ORGANIZATION,
          FIXTURE_USER,
          FIXTURE_MEMBER,
        ]);
        await withFixtureAuthor(client, async (scoped) => {
          await scoped.unsafe(LIBRARY_ITEM_INSERTS.agent_skills);
        });
      },
    },
  );
const seedTeamSkill = async (client: SQL) => {
  await exec(client, [FIXTURE_ORGANIZATION, FIXTURE_USER, FIXTURE_MEMBER]);
  await withFixtureAuthor(client, async (scoped) => {
    await scoped.unsafe(`INSERT INTO agent_skills (id, organization_id, user_id, scope, origin, slug, name, description, content_hash, body)
      VALUES ('${ID}', 'org', 'user', 'team', 'authored', 'fixture', 'Fixture', 'Fixture', repeat('a',64), 'Fixture')`);
  });
};

/** A detected citation, as every row stored before the stated ones is. */
const libraryCitationSeed = (constraint: string) =>
  typedNoRowSeed(
    libraryCitationOccurrences,
    constraint,
    {
      id: toSafeId(ID),
      organizationId: toSafeId("org"),
      editionId: toSafeId(ID),
      revisionId: toSafeId(ID),
      sectionId: toSafeId(ID),
      blockAnchorId: "fixture",
      startOffset: 0,
      endOffset: 3,
      rawText: "§ 1",
      relation: "cites",
      evidence: "prose",
      resolutionStatus: "unresolved",
      targetKind: "statute_provision",
    },
    { scoped: true },
  );

const SEEDS = {
  agent_skill_proposals_status_check: proposalSeed(
    "agent_skill_proposals_status_check",
  ),
  agent_skill_proposals_decision_timing_check: proposalSeed(
    "agent_skill_proposals_decision_timing_check",
  ),
  agent_skill_proposals_law_check: proposalSeed(
    "agent_skill_proposals_law_check",
  ),
  agent_skill_proposals_law_signal_fk: proposalSeed(
    "agent_skill_proposals_law_signal_fk",
  ),

  signal_events_type_check: noRowSeed(
    "signal_events",
    "signal_events_type_check",
    `INSERT INTO signal_events (id, organization_id, signal_id, type) VALUES ('${ID_2}', 'org', '${ID}', 'reopened')`,
  ),
  signals_kind_check: signalSeed("signals_kind_check"),
  signals_kind_origin_check: signalSeed("signals_kind_origin_check"),
  "agent-skill-default-grants": {
    kind: "row-work",
    ...repairedWhen(
      "agent-skill-default-grants",
      "SELECT EXISTS(SELECT 1 FROM agent_skill_grants WHERE skill_id = $1::uuid AND grantee_type = 'organization' AND tier = 'view') AS repaired",
    ),
    seed: async (client) => {
      await seedTeamSkill(client);
      // Defaults are owed only while no policy lets anybody take a grant away.
      await exec(client, [
        "DROP POLICY skill_grant_delete ON agent_skill_grants",
        `DELETE FROM agent_skill_grants WHERE skill_id = '${ID}'`,
      ]);
    },
    writerLock: { id: ID, table: "agent_skills" },
  },
  agent_skill_grants_skill_fk: {
    kind: "no-row-work",
    tables: ["agent_skill_grants"],
    snapshot: async (client) =>
      await snapshotRows(client, ["agent_skill_grants"]),
    seed: async (client) => {
      await seedTeamSkill(client);
      await exec(client, [
        "ALTER TABLE agent_skill_grants DROP CONSTRAINT agent_skill_grants_skill_fk",
        "ALTER TABLE agent_skill_grants ADD CONSTRAINT agent_skill_grants_skill_id_fk FOREIGN KEY (skill_id) REFERENCES agent_skills(id) ON DELETE CASCADE",
      ]);
    },
  },
  ...LIBRARY_LAST_EDITOR_SEEDS,
  ...FILING_YEAR_REINDEX_SEEDS,
  ...EARLIER_NOT_VALID_SEEDS,
  "chat-content-v3": {
    kind: "row-work",
    assertPending: async (client, id) => {
      const rows = await client<{ version: number }[]>`
        SELECT (content->>'version')::integer AS version
        FROM chat_messages WHERE id = ${id}`;
      expect(rows.at(0)?.version, "chat-content-v3").toBe(1);
    },
    assertRepaired: async (client, id) => {
      const rows = await client<{ version: number }[]>`
        SELECT (content->>'version')::integer AS version
        FROM chat_messages WHERE id = ${id}`;
      expect(rows.at(0)?.version, "chat-content-v3").toBe(3);
    },
    seed: async (client) => {
      await invalidateConstraint(
        client,
        "chat_messages",
        "chat_messages_content_v3_check",
        async () => {
          await exec(client, [
            `INSERT INTO organization (id, name, slug, created_at) VALUES ('org', 'Org', 'org', now())`,
            `INSERT INTO "user" (id, name, email) VALUES ('user', 'User', 'user@example.invalid')`,
            FIXTURE_CHAT_THREAD,
            `INSERT INTO chat_messages (id, thread_id, user_id, role, content) VALUES ('${ID_2}', '${ID}', 'user', 'user', '{"version":1,"data":[{"type":"text","text":"old"}]}'::jsonb)`,
            `INSERT INTO chat_messages (id, thread_id, user_id, role, content) VALUES ('${ID_3}', '${ID}', 'user', 'user', '{"version":3,"data":[{"type":"text","text":"repaired"}]}'::jsonb)`,
          ]);
        },
      );
    },
    writerLock: { id: ID_2, table: "chat_messages" },
  },
  "decision-date-ceiling": {
    kind: "row-work",
    assertPending: async (client, id) => {
      const rows = await client<{ repaired: boolean }[]>`
        SELECT decision_date IS NULL AS repaired
        FROM case_law_decisions WHERE id = ${id}`;
      expect(rows.at(0)?.repaired, "decision-date-ceiling").toBeFalse();
    },
    assertRepaired: async (client, id) => {
      const rows = await client<{ repaired: boolean }[]>`
        SELECT decision_date IS NULL AS repaired
        FROM case_law_decisions WHERE id = ${id}`;
      expect(rows.at(0)?.repaired, "decision-date-ceiling").toBeTrue();
    },
    seed: async (client) => {
      await invalidateConstraint(
        client,
        "case_law_decisions",
        "case_law_decisions_decision_date_bounds",
        async () => {
          await exec(client, [
            FIXTURE_CASE_LAW_SOURCE,
            `INSERT INTO case_law_decisions (id, source_id, case_number, court, country, language, decision_date) VALUES ('${ID_2}', '${ID}', '1', 'Court', 'CZE', 'cs', '9999-01-01')`,
            `INSERT INTO case_law_decisions (id, source_id, case_number, court, country, language, decision_date) VALUES ('${ID_3}', '${ID}', '2', 'Court', 'CZE', 'cs', '9999-01-01')`,
          ]);
        },
      );
    },
    writerLock: { id: ID_2, table: "case_law_decisions" },
  },
  "corpus-projection-delete-receipt": {
    kind: "row-work",
    assertPending: async (client, id) => {
      const rows = await client<{ repaired: boolean }[]>`
        SELECT delete_task_created_at IS NOT NULL AS repaired
        FROM corpus_index_projection_intents WHERE id = ${id}`;
      expect(
        rows.at(0)?.repaired,
        "corpus-projection-delete-receipt",
      ).toBeFalse();
    },
    assertRepaired: async (client, id) => {
      const rows = await client<{ repaired: boolean }[]>`
        SELECT delete_task_created_at = updated_at AS repaired
        FROM corpus_index_projection_intents WHERE id = ${id}`;
      expect(
        rows.at(0)?.repaired,
        "corpus-projection-delete-receipt",
      ).toBeTrue();
    },
    seed: async (client) => {
      await invalidateConstraint(
        client,
        "corpus_index_projection_intents",
        "corpus_index_projection_intents_delete_receipt_paired",
        async () => {
          await withoutFixtureGuards(
            client,
            ["corpus_index_generations", "corpus_index_projection_intents"],
            async () => {
              await client.unsafe(
                "INSERT INTO corpus_index_generations (family, generation, cluster, manifest_digest, status) VALUES ('case_law', 'case_law_v1', 'q09', repeat('c', 64), 'serving')",
              );
              await client.unsafe(
                `INSERT INTO corpus_index_projection_intents (id, family, generation, entity_id, epoch, fingerprint, index_id, status, append_started_at, append_publish_barrier_at, cleanup_not_before, cleanup_started_at, delete_opstamp) VALUES ('${ID}', 'case_law', 'case_law_v1', '${ID_2}', 1, repeat('a', 64), 'i', 'cleanup_committed', now(), now(), now(), now(), 1)`,
              );
              await client.unsafe(
                `INSERT INTO corpus_index_projection_intents (id, family, generation, entity_id, epoch, fingerprint, index_id, status, append_started_at, append_publish_barrier_at, cleanup_not_before, cleanup_started_at, delete_opstamp) VALUES ('${ID_3}', 'case_law', 'case_law_v1', '${ID_2}', 2, repeat('b', 64), 'i2', 'cleanup_committed', now(), now(), now(), now(), 1)`,
              );
            },
          );
        },
      );
    },
    writerLock: { id: ID, table: "corpus_index_projection_intents" },
  },
  "corpus-projection-delete-tasks": {
    kind: "row-work",
    assertPending: async (client, id) => {
      const rows = await client<{ repaired: boolean }[]>`
        SELECT EXISTS (
          SELECT 1
          FROM corpus_index_projection_delete_tasks task
          JOIN corpus_index_projection_intents revision
            ON revision.family = task.family
           AND revision.generation = task.generation
           AND revision.index_id = task.index_id
           AND revision.delete_opstamp = task.delete_opstamp
          WHERE revision.id = ${id}
        ) AS repaired`;
      expect(
        rows.at(0)?.repaired,
        "corpus-projection-delete-tasks",
      ).toBeFalse();
    },
    assertRepaired: async (client, id) => {
      const rows = await client<{ repaired: boolean }[]>`
        SELECT EXISTS (
          SELECT 1
          FROM corpus_index_projection_delete_tasks task
          JOIN corpus_index_projection_intents revision
            ON revision.family = task.family
           AND revision.generation = task.generation
           AND revision.index_id = task.index_id
           AND revision.delete_opstamp = task.delete_opstamp
          WHERE revision.id = ${id}
            AND task.task_created_at = revision.delete_task_created_at
            AND task.cleanup_started_at = revision.cleanup_started_at
        ) AS repaired`;
      expect(rows.at(0)?.repaired, "corpus-projection-delete-tasks").toBeTrue();
    },
    seed: async (client) => {
      // Receipts recorded before the queue's triggers existed: the triggers
      // pause while the rows are written, so no task row exists yet.
      await withoutFixtureGuards(
        client,
        ["corpus_index_generations", "corpus_index_projection_intents"],
        async () => {
          await client.unsafe(
            "INSERT INTO corpus_index_generations (family, generation, cluster, manifest_digest, status) VALUES ('case_law', 'case_law_v1', 'q09', repeat('c', 64), 'serving')",
          );
          await client.unsafe(
            `INSERT INTO corpus_index_projection_intents (id, family, generation, entity_id, epoch, fingerprint, index_id, status, append_started_at, append_publish_barrier_at, cleanup_not_before, cleanup_started_at, delete_opstamp, delete_task_created_at) VALUES ('${ID}', 'case_law', 'case_law_v1', '${ID_2}', 1, repeat('a', 64), 'i', 'cleanup_committed', now(), now(), now(), now(), 1, now())`,
          );
          await client.unsafe(
            `INSERT INTO corpus_index_projection_intents (id, family, generation, entity_id, epoch, fingerprint, index_id, status, append_started_at, append_publish_barrier_at, cleanup_not_before, cleanup_started_at, delete_opstamp, delete_task_created_at) VALUES ('${ID_3}', 'case_law', 'case_law_v1', '${ID_2}', 2, repeat('b', 64), 'i2', 'cleanup_committed', now(), now(), now(), now(), 2, now())`,
          );
        },
      );
    },
    writerLock: { id: ID, table: "corpus_index_projection_intents" },
  },
  corpus_index_projection_intents_append_fault_values: noRowSeed(
    "corpus_index_projection_intents",
    "corpus_index_projection_intents_append_fault_values",
    OFFLINE_COMMITTED_INTENT_INSERT,
  ),
  corpus_index_projection_intents_append_fault_shape: noRowSeed(
    "corpus_index_projection_intents",
    "corpus_index_projection_intents_append_fault_shape",
    OFFLINE_COMMITTED_INTENT_INSERT,
  ),
  corpus_index_projection_states_failure_kind_values: noRowSeed(
    "corpus_index_projection_states",
    "corpus_index_projection_states_failure_kind_values",
    BLOCKED_PROJECTION_STATE_INSERT,
  ),
  corpus_index_projection_states_no_progress_attempts_nonnegative: noRowSeed(
    "corpus_index_projection_states",
    "corpus_index_projection_states_no_progress_attempts_nonnegative",
    BLOCKED_PROJECTION_STATE_INSERT,
  ),
  corpus_index_projection_states_work_shape: noRowSeed(
    "corpus_index_projection_states",
    "corpus_index_projection_states_work_shape",
    BLOCKED_PROJECTION_STATE_INSERT,
  ),
  corpus_index_projection_states_append_request_cap_values: noRowSeed(
    "corpus_index_projection_states",
    "corpus_index_projection_states_append_request_cap_values",
    BLOCKED_PROJECTION_STATE_INSERT,
  ),
  "entity-feature-row-gates": {
    kind: "row-work",
    assertPending: async (client, id) => {
      const rows = await client<{ gate: string }[]>`
        SELECT entity_feature_gate AS gate FROM entities WHERE id = ${id}`;
      expect(rows.at(0)?.gate, "entity-feature-row-gates").toBe("pending");
    },
    assertRepaired: async (client, id) => {
      const rows = await client<{ gate: string }[]>`
        SELECT entity_feature_gate AS gate FROM entities WHERE id = ${id}`;
      expect(rows.at(0)?.gate, "entity-feature-row-gates").toBe("open");
    },
    seed: async (client) => {
      await invalidateConstraint(
        client,
        "entities",
        "entity_feature_gate_ready_check",
        async () => {
          await withoutFixtureGuards(client, ["entities"], async () => {
            await client.unsafe(
              `INSERT INTO entities (id, workspace_id, name, entity_feature_gate) VALUES ('${ID}', '${ID_2}', 'Writer entity', 'pending'), ('${ID_3}', '${ID_2}', 'Repair entity', 'pending')`,
            );
          });
        },
      );
      await client.unsafe('DROP POLICY "workspace_entity_feature" ON entities');
    },
    writerLock: { id: ID, table: "entities" },
  },
  "deleted-account-delivery-failures": {
    kind: "row-work",
    ...repairedWhen(
      "deleted-account-delivery-failures",
      `SELECT email_undeliverable_address IS NULL AND email_undeliverable_reason IS NULL AND email_undeliverable_at IS NULL AS repaired FROM "user" WHERE id = $1`,
    ),
    seed: async (client) => {
      await client.unsafe(
        `INSERT INTO "user" (id, name, email, deleted_at, email_undeliverable_address, email_undeliverable_reason, email_undeliverable_at) VALUES ('erased', 'Deleted account', 'deleted-erased@example.invalid', now(), 'person@example.invalid', 'suppressed', now())`,
      );
    },
    writerLock: { id: "erased", table: "user" },
  },
  "better-auth-oauth-resources": {
    kind: "row-work",
    assertPending: async (client, id) => {
      const rows = await client<{ repaired: boolean }[]>`
        SELECT cardinality(allowed_scopes) > 0 AS repaired
        FROM oauth_resource WHERE id = ${id}`;
      expect(rows.at(0)?.repaired, "better-auth-oauth-resources").toBeFalse();
    },
    assertRepaired: async (client, id) => {
      const rows = await client<{ repaired: boolean }[]>`
        SELECT cardinality(allowed_scopes) > 0 AS repaired
        FROM oauth_resource WHERE id = ${id}`;
      expect(rows.at(0)?.repaired, "better-auth-oauth-resources").toBeTrue();
    },
    seed: async (client) => {
      const resource = buildBetterAuthOAuthResources("https://test.invalid").at(
        0,
      );
      if (resource === undefined) {
        panic("Expected an OAuth resource");
      }
      await client.unsafe(
        "INSERT INTO oauth_resource (id, identifier, name, allowed_scopes) VALUES ($1, $2, $3, ARRAY[]::text[])",
        [ID, resource.identifier, resource.name],
      );
    },
    writerLock: { id: ID, table: "oauth_resource" },
  },
  // A template counted by its former lifetime counter (3) whose usage row
  // holds one counted use: the carry adds the counter while a writer holds
  // the template.
  "library-usage-all-time-template-counters": {
    kind: "row-work",
    ...repairedWhen(
      "library-usage-all-time-template-counters",
      "SELECT template.use_count = 0 AND item.all_time_uses = 4 AS repaired FROM templates AS template JOIN library_usage_items AS item ON item.item_id = template.id WHERE template.id = $1::uuid",
    ),
    seed: async (client) => {
      await exec(client, [
        FIXTURE_ORGANIZATION,
        FIXTURE_USER,
        `INSERT INTO templates (id, organization_id, name, file_name, s3_key, size_bytes, created_by, use_count, last_used_at) VALUES ('${ID}', 'org', 'Template', 'template.docx', 'org/templates/template.docx', 1, 'user', 3, now() - interval '30 days')`,
        `INSERT INTO library_usage_items (organization_id, item_kind, item_id, template_id, all_time_uses) VALUES ('org', 'template', '${ID}', '${ID}', 1)`,
      ]);
    },
    writerLock: { id: ID, table: "templates" },
  },
  // A comment on a list item a writer holds: the moved row leaves its table,
  // so the writer contends for the item both tables reference.
  "list-comments-into-comments": {
    kind: "row-work",
    ...repairedWhen(
      "list-comments-into-comments",
      "SELECT EXISTS (SELECT 1 FROM comments WHERE entity_id = $1::uuid AND body = 'Checked') AND NOT EXISTS (SELECT 1 FROM legal_list_item_comments WHERE item_entity_id = $1::uuid) AS repaired",
    ),
    seed: async (client) => {
      await exec(client, [
        FIXTURE_ORGANIZATION,
        FIXTURE_USER,
        FIXTURE_WORKSPACE,
      ]);
      await withFixtureEntity(client);
      await exec(client, [
        `INSERT INTO legal_lists (id, workspace_id, name, created_by) VALUES ('${ID_2}', '${WORKSPACE_ID}', 'List', 'user')`,
        `INSERT INTO legal_list_items (entity_id, workspace_id, list_id, position, added_by) VALUES ('${ENTITY_ID}', '${WORKSPACE_ID}', '${ID_2}', 'a', 'user')`,
        `INSERT INTO legal_list_item_comments (id, workspace_id, list_id, item_entity_id, body, author_id) VALUES ('${ID}', '${WORKSPACE_ID}', '${ID_2}', '${ENTITY_ID}', 'Checked', 'user')`,
      ]);
    },
    writerLock: { id: ENTITY_ID, table: "entities" },
  },
  // A usage row recorded before uses counted all time, its recount waiting
  // for the window to move: the carry marks it due while a writer holds it.
  "library-usage-all-time-uncounted": {
    kind: "row-work",
    ...repairedWhen(
      "library-usage-all-time-uncounted",
      "SELECT refresh_due_at <= now() AS repaired FROM library_usage_items WHERE item_id = $1::uuid",
    ),
    seed: async (client) => {
      await exec(client, [
        FIXTURE_ORGANIZATION,
        FIXTURE_USER,
        `INSERT INTO templates (id, organization_id, name, file_name, s3_key, size_bytes, created_by) VALUES ('${ID}', 'org', 'Template', 'template.docx', 'org/templates/template.docx', 1, 'user')`,
        `INSERT INTO library_usage_items (organization_id, item_kind, item_id, template_id, refresh_due_at) VALUES ('org', 'template', '${ID}', '${ID}', now() + interval '1 day')`,
        `INSERT INTO library_usage_events (organization_id, item_kind, item_id, operation_key, user_id) VALUES ('org', 'template', '${ID}', 'entity:fixture', 'user')`,
      ]);
    },
    writerLock: {
      column: "item_id",
      id: ID,
      organizationId: "org",
      table: "library_usage_items",
    },
  },
  // A grant made before its session was recorded, whose refresh token names
  // the session that authorized it.
  "oauth-consent-granting-session": {
    kind: "row-work",
    ...repairedWhen(
      "oauth-consent-granting-session",
      "SELECT granting_session_id IS NOT DISTINCT FROM 'session' AS repaired FROM oauth_consent WHERE id = $1",
    ),
    seed: async (client) => {
      await exec(client, [
        FIXTURE_USER,
        FIXTURE_SESSION,
        `INSERT INTO oauth_client (id, client_id, redirect_uris) VALUES ('client', 'client', ARRAY['https://app.example.invalid/callback'])`,
        `INSERT INTO oauth_consent (id, client_id, user_id, reference_id, scopes) VALUES ('${ID}', 'client', 'user', 'org', ARRAY['openid'])`,
        `INSERT INTO oauth_refresh_token (id, token, client_id, session_id, user_id, reference_id, expires_at, scopes) VALUES ('${ID_2}', 'refresh-token', 'client', 'session', 'user', 'org', now() + interval '1 day', ARRAY['openid'])`,
      ]);
    },
    writerLock: { id: ID, table: "oauth_consent" },
  },
  sanctions_contact_marks_attempt_count_check: noRowSeed(
    "sanctions_contact_marks",
    "sanctions_contact_marks_attempt_count_check",
    `INSERT INTO sanctions_contact_marks (organization_id, contact_id) VALUES ('org', '${ID}')`,
  ),
  contacts_sanctions_monitoring_mode_check: contactNoRowSeed(
    "contacts_sanctions_monitoring_mode_check",
  ),
  organization_settings_sanctions_monitoring_mode_check: noRowSeed(
    "organization_settings",
    "organization_settings_sanctions_monitoring_mode_check",
    `INSERT INTO organization_settings (id, organization_id) VALUES ('${ID}', 'org')`,
  ),
  sanctions_contact_matches_disposition_check: noRowSeed(
    "sanctions_contact_matches",
    "sanctions_contact_matches_disposition_check",
    `INSERT INTO sanctions_contact_matches (organization_id, contact_id, source_id, source_entry_id, edition_id, state, disposition, contact_fingerprint, entry_hash, match, updated_at) VALUES ('org', '${ID}', 'source', 'entry', '${ID_2}', 'active', 'needs-review', 'contact', 'entry', '{}', now())`,
  ),
  sanctions_screening_events_type_check: noRowSeed(
    "sanctions_screening_events",
    "sanctions_screening_events_type_check",
    `INSERT INTO sanctions_screening_events (id, organization_id, contact_id, source_id, source_entry_id, type, new_edition_id, reason, created_at) VALUES ('${ID}', 'org', '${ID_2}', 'source', 'entry', 'new', '${ID_3}', 'fixture', now())`,
  ),
  sanctions_contact_screenings_status_check: noRowSeed(
    "sanctions_contact_screenings",
    "sanctions_contact_screenings_status_check",
    `INSERT INTO sanctions_contact_screenings (organization_id, contact_id, source_id, edition_id, status, contact_fingerprint, checked_at) VALUES ('org', '${ID}', 'source', '${ID_2}', 'clear', 'contact', now())`,
  ),
  sanctions_contact_screenings_incomplete_edition_check: noRowSeed(
    "sanctions_contact_screenings",
    "sanctions_contact_screenings_incomplete_edition_check",
    `INSERT INTO sanctions_contact_screenings (organization_id, contact_id, source_id, edition_id, status, contact_fingerprint, checked_at) VALUES ('org', '${ID}', 'source', '${ID_2}', 'incomplete', 'contact', now())`,
  ),
  // A list made before purposes were recorded holds none.
  legal_lists_purpose_check: noRowSeed(
    "legal_lists",
    "legal_lists_purpose_check",
    `INSERT INTO legal_lists (id, workspace_id, name) VALUES ('${ID}', '${WORKSPACE_ID}', 'Chronology')`,
  ),
  legal_list_verification_runs_error_code_check: noRowSeed(
    "legal_list_verification_runs",
    "legal_list_verification_runs_error_code_check",
    `INSERT INTO legal_list_verification_runs (id, organization_id, workspace_id, entity_id, file_field_id, entity_version_id, content_sha256, evidence, entity_feature_gate) VALUES ('${ID}', 'org', '${ID_2}', '${ID_3}', '00000000-0000-4000-8000-000000000004', '00000000-0000-4000-8000-000000000005', repeat('a', 64), '{"facts":[],"listId":"fixture"}', 'open')`,
  ),
  legal_reader_annotations_target_type_values: annotationNoRowSeed(
    "legal_reader_annotations_target_type_values",
  ),
  legal_reader_annotations_verification_claim_shape: annotationNoRowSeed(
    "legal_reader_annotations_verification_claim_shape",
  ),
  legal_reader_annotations_workspace_organization_fk: annotationNoRowSeed(
    "legal_reader_annotations_workspace_organization_fk",
  ),
  invoices_payment_instruction_check: invoiceFkSeed(
    "invoices_payment_instruction_check",
  ),
  invoices_language_check: noRowSeed(
    "invoices",
    "invoices_language_check",
    `INSERT INTO invoices (id, organization_id, workspace_id, invoice_number, invoice_date, currency, status) VALUES ('${ID}', 'org', '${ID_2}', 'INV-1', '2026-09-30', 'EUR', 'draft')`,
  ),
  invoices_corrects_invoice_fk: noRowSeed(
    "invoices",
    "invoices_corrects_invoice_fk",
    `INSERT INTO invoices (id, organization_id, workspace_id, invoice_number, invoice_date, currency, status) VALUES ('${ID}', 'org', '${ID_2}', 'INV-1', '2026-09-30', 'EUR', 'draft')`,
  ),
  number_series_allocations_invoice_fk: noRowSeed(
    "number_series_allocations",
    "number_series_allocations_invoice_fk",
    `INSERT INTO number_series_allocations (organization_id, series_id, document_type, number, issued_at) VALUES ('org', '${ID_2}', 'invoice', 'INV-1', '2026-09-30T00:00:00Z')`,
    { scoped: true },
  ),
  "number-allocation-owner": {
    kind: "row-work",
    ...repairedWhen(
      "number-allocation-owner",
      "SELECT a.invoice_id IS NOT DISTINCT FROM $1::uuid AS repaired FROM number_series_allocations a JOIN invoices i ON i.invoice_number = a.number WHERE i.id = $1",
    ),
    seed: async (client) => {
      await withMatter(client);
      await client.unsafe(
        `INSERT INTO invoices (id, organization_id, workspace_id, invoice_number, invoice_date, currency, status, finalized_at) VALUES ('${ID}', 'org', '${WORKSPACE_ID}', 'INV-1', '2026-09-30', 'EUR', 'finalized', now()), ('${ID_2}', 'org', '${WORKSPACE_ID}', 'INV-2', '2026-09-30', 'EUR', 'finalized', now())`,
      );
      // Both series tables force row security on their owner.
      await withFixtureAuthor(client, async (scoped) => {
        await scoped.unsafe(
          `INSERT INTO number_series (id, organization_id, document_type, name, pattern, padding) VALUES ('${ID_3}', 'org', 'invoice', 'Invoices', 'INV-{SEQ}', 1)`,
        );
        await scoped.unsafe(
          `INSERT INTO number_series_allocations (organization_id, series_id, document_type, number, issued_at) VALUES ('org', '${ID_3}', 'invoice', 'INV-1', '2026-09-30T00:00:00Z'), ('org', '${ID_3}', 'invoice', 'INV-2', '2026-09-30T00:00:00Z')`,
        );
      });
    },
    writerLock: { id: ID, table: "invoices" },
  },
  contacts_invoice_language_check: contactNoRowSeed(
    "contacts_invoice_language_check",
  ),
  organization_settings_invoice_language_check: noRowSeed(
    "organization_settings",
    "organization_settings_invoice_language_check",
    `INSERT INTO organization_settings (id, organization_id) VALUES ('${ID}', 'org')`,
  ),
  organization_settings_tool_services_check: noRowSeed(
    "organization_settings",
    "organization_settings_tool_services_check",
    `INSERT INTO organization_settings (id, organization_id) VALUES ('${ID}', 'org')`,
  ),
  organization_settings_sharepoint_file_write_check: noRowSeed(
    "organization_settings",
    "organization_settings_sharepoint_file_write_check",
    `INSERT INTO organization_settings (id, organization_id) VALUES ('${ID}', 'org')`,
  ),
  organization_settings_sharepoint_access_policy_check: noRowSeed(
    "organization_settings",
    "organization_settings_sharepoint_access_policy_check",
    `INSERT INTO organization_settings (id, organization_id) VALUES ('${ID}', 'org')`,
  ),
  owed_work_kind_check: noRowSeed(
    "owed_work",
    "owed_work_kind_check",
    `INSERT INTO owed_work (kind, source_id, organization_id, payload, run_at) VALUES ('task_comment_mention', '${ID}', 'org', '{}', now())`,
  ),
  desktop_runner_runs_lost_reason_check: noRowSeed(
    "desktop_runner_runs",
    "desktop_runner_runs_lost_reason_check",
    `INSERT INTO desktop_runner_runs (run_id, user_id, organization_id, desktop_id, device_jkt, harness, harness_version, workspace_ids, state, lost_reason, lease_expires_at) VALUES ('${ID}', 'user', 'org', '${ID_2}', 'device', 'codex', '1.0.0', '{}', 'lost', 'turned_off_by_member', now() + interval '1 minute')`,
  ),
  organization_settings_local_run_network_mode_check: noRowSeed(
    "organization_settings",
    "organization_settings_local_run_network_mode_check",
    `INSERT INTO organization_settings (id, organization_id) VALUES ('${ID}', 'org')`,
  ),
  organization_settings_local_run_network_domains_check: noRowSeed(
    "organization_settings",
    "organization_settings_local_run_network_domains_check",
    `INSERT INTO organization_settings (id, organization_id, local_run_network_mode, local_run_network_domains) VALUES ('${ID}', 'org', 'allowlist', ARRAY['registry.npmjs.org'])`,
  ),
  seller_profiles_logo_check: typedNoRowSeed(
    sellerProfiles,
    "seller_profiles_logo_check",
    FIXTURE_SELLER_PROFILE,
    { scoped: true },
  ),
  seller_profiles_invoice_layout_check: typedNoRowSeed(
    sellerProfiles,
    "seller_profiles_invoice_layout_check",
    FIXTURE_SELLER_PROFILE,
    { scoped: true },
  ),
  organization_access_states_origin_domain: noRowSeed(
    "organization_access_states",
    "organization_access_states_origin_domain",
    `INSERT INTO organization_access_states (organization_id, state, origin) VALUES ('${ID}', 'self_managed_keys', 'creation')`,
  ),
  "contact-vat-id": {
    kind: "row-work",
    ...repairedWhen(
      "contact-vat-id",
      `SELECT vat_id IS NOT DISTINCT FROM '${VAT_ID}' AND tax_id IS NULL AS repaired FROM contacts WHERE id = $1`,
      true,
    ),
    seed: async (client) => {
      await client.unsafe(FIXTURE_ORGANIZATION);
      await invalidateConstraint(
        client,
        "contacts",
        "contacts_vat_id_check",
        async () => {
          await withFixtureAuthor(client, async (scoped) => {
            await scoped.unsafe(
              `INSERT INTO contacts (id, organization_id, type, display_name, tax_id) VALUES ('${ID_2}', 'org', 'organization', 'Writer contact', '${VAT_ID}'), ('${ID_3}', 'org', 'organization', 'Repair contact', '${VAT_ID}')`,
            );
          });
        },
      );
    },
    writerLock: { id: ID_2, organizationId: "org", table: "contacts" },
  },
  // A connection stored before the granted scope was recorded.
  "sharepoint-connection-scope": {
    kind: "row-work",
    ...repairedWhen(
      "sharepoint-connection-scope",
      "SELECT status = 'reconnect_required' AS repaired FROM sharepoint_connections WHERE id = $1",
    ),
    seed: async (client) => {
      await exec(client, [FIXTURE_ORGANIZATION, FIXTURE_USER]);
      await invalidateConstraint(
        client,
        "sharepoint_connections",
        "sharepoint_connections_state_fields_check",
        async () => {
          await client.unsafe(
            `INSERT INTO sharepoint_connections (id, organization_id, user_id, access_token_encrypted, access_token_iv, status) VALUES ('${ID_2}', 'org', 'user', decode('0a0b', 'hex'), decode('0c', 'hex'), 'connected')`,
          );
        },
      );
    },
    writerLock: { id: ID_2, table: "sharepoint_connections" },
  },
  case_law_decisions_parsed_source_complete: {
    kind: "no-row-work",
    tables: ["case_law_decisions"],
    snapshot: async (client) =>
      await snapshotRows(client, ["case_law_decisions"]),
    seed: async (client) => {
      await client.unsafe(FIXTURE_CASE_LAW_SOURCE);
      await invalidateConstraint(
        client,
        "case_law_decisions",
        "case_law_decisions_parsed_source_complete",
        async () => {
          await client.unsafe(FIXTURE_CASE_LAW_DECISION);
        },
      );
    },
  },
  case_law_decisions_source_redistribution_values: {
    kind: "no-row-work",
    tables: ["case_law_decisions"],
    snapshot: async (client) =>
      await snapshotRows(client, ["case_law_decisions"]),
    seed: async (client) => {
      await client.unsafe(FIXTURE_CASE_LAW_SOURCE);
      await invalidateConstraint(
        client,
        "case_law_decisions",
        "case_law_decisions_source_redistribution_values",
        async () => {
          await client.unsafe(FIXTURE_CASE_LAW_DECISION);
        },
      );
    },
  },
  // A redacted decision whose payload is erased: no redaction job is left
  // for the tombstone backfill, so the check validates.
  "case-law-redacted-payload-erased": {
    kind: "no-row-work",
    tables: ["case_law_decisions"],
    snapshot: async (client) =>
      await snapshotRows(client, ["case_law_decisions"]),
    seed: async (client) => {
      await client.unsafe(FIXTURE_CASE_LAW_SOURCE);
      await invalidateConstraint(
        client,
        "case_law_decisions",
        "case_law_decisions_redacted_payload_erased",
        async () => {
          await client.unsafe(
            `INSERT INTO case_law_decisions (id, source_id, case_number, court, country, language, redacted_at) VALUES ('${ID_2}', '${ID}', '1', 'Court', 'CZE', 'cs', now())`,
          );
        },
      );
    },
  },
  agent_skills_single_binding_check: skillBindingNoRowSeed(
    "agent_skills_single_binding_check",
  ),
  agent_skills_bound_workspace_fk: skillBindingNoRowSeed(
    "agent_skills_bound_workspace_fk",
  ),
  agent_skills_bound_client_fk: skillBindingNoRowSeed(
    "agent_skills_bound_client_fk",
  ),
  agent_skills_icon_check: skillBindingNoRowSeed("agent_skills_icon_check"),
  agent_skills_publication_check: skillBindingNoRowSeed(
    "agent_skills_publication_check",
  ),
  agent_skills_unpublished_off_check: skillBindingNoRowSeed(
    "agent_skills_unpublished_off_check",
  ),
  "corpus-projection-cleanup-stall": {
    kind: "no-row-work",
    tables: ["corpus_index_projection_intents"],
    snapshot: async (client) =>
      await snapshotRows(client, ["corpus_index_projection_intents"]),
    seed: async (client) => {
      for (const constraint of [
        "corpus_index_projection_intents_status_values",
        "corpus_index_projection_intents_status_shape",
        "corpus_index_projection_intents_delete_reissues_nonnegative",
      ]) {
        await invalidateConstraint(
          client,
          "corpus_index_projection_intents",
          constraint,
        );
      }
      await withoutFixtureGuards(
        client,
        ["corpus_index_projection_intents"],
        async () => {
          await client.unsafe(
            `INSERT INTO corpus_index_projection_intents (id, family, generation, entity_id, epoch, fingerprint, index_id, status, append_started_at, append_publish_barrier_at, cleanup_not_before, cleanup_started_at, delete_opstamp, delete_task_created_at, updated_at) VALUES ('${ID}', 'case_law', 'case_law_v1', '${ID_2}', 1, repeat('a', 64), 'i', 'cleanup_committed', now(), now(), now(), now(), 1, now(), now())`,
          );
        },
      );
    },
  },
  "chat-run-text-boundaries": {
    kind: "row-work",
    ...repairedWhen(
      "chat-run-text-boundaries",
      "SELECT text_boundary_initialization IS NOT DISTINCT FROM 'recorded' AND text_message_end_seq IS NOT DISTINCT FROM 2 AS repaired FROM chat_run_log_entries WHERE run_id = $1 AND seq = 1",
    ),
    seed: async (client) => {
      await withoutFixtureGuards(client, ["chat_run_log_entries"], async () => {
        await client.unsafe(
          `INSERT INTO chat_run_log_entries (organization_id, run_id, seq, batch_id, batch_index, chunk) SELECT 'org', run_id, seq, '${ID}', seq, jsonb_build_object('type', type, 'messageId', 'message') FROM (VALUES ('run-writer'), ('run-repair')) AS runs(run_id) CROSS JOIN (VALUES (1, 'TEXT_MESSAGE_START'), (2, 'TEXT_MESSAGE_END')) AS events(seq, type)`,
        );
      });
    },
    writerLock: {
      column: "run_id",
      id: "run-writer",
      table: "chat_run_log_entries",
    },
  },
  account_audit_logs_event_type_check: noRowSeed(
    "account_audit_logs",
    "account_audit_logs_event_type_check",
    `INSERT INTO account_audit_logs (id, user_id, event_type, resource_id, group_id) VALUES ('${ID}', 'user', 'organization.created', 'org', '${ID_2}')`,
    { scoped: true },
  ),
  session_sign_ins_location_check: noRowSeed(
    "session_sign_ins",
    "session_sign_ins_location_check",
    `INSERT INTO session_sign_ins (session_id, location_kind) VALUES ('session', 'unknown')`,
    {
      parents: async (client) => {
        await exec(client, [FIXTURE_USER, FIXTURE_SESSION]);
      },
    },
  ),
  library_usage_items_skill_fk: libraryUsageOrganizationKeySeed(
    SKILL_ORGANIZATION_KEY,
    "skill",
    async (client) =>
      await withFixtureAuthor(client, async (scoped) => {
        await scoped.unsafe(
          `INSERT INTO agent_skills (id, organization_id, user_id, scope, origin, slug, name, description, content_hash, body) VALUES ('${ID}', 'org', 'user', 'private', 'authored', 'fixture', 'Fixture', 'Fixture', repeat('a', 64), 'Fixture')`,
        );
      }),
  ),
  library_usage_items_style_set_fk: libraryUsageOrganizationKeySeed(
    STYLE_SET_ORGANIZATION_KEY,
    "style_set",
    async (client) => {
      await client.unsafe(
        `INSERT INTO style_sets (id, organization_id, name, file_name, s3_key, size_bytes, created_by) VALUES ('${ID}', 'org', 'Style', 'style.docx', 'org/style', 16, 'user')`,
      );
    },
  ),
  "invoice-number-duplicates": {
    kind: "row-work",
    ...repairedWhen(
      "invoice-number-duplicates",
      "SELECT number_duplicate AS repaired FROM invoices WHERE id = $1",
    ),
    seed: async (client) => {
      await withMatter(client);
      await withFixtureAuthor(client, async (scoped) => {
        await scoped.unsafe(
          `INSERT INTO seller_profiles (id, organization_id, legal_name, default_currency) VALUES ('${ID_3}', 'org', 'Example Law Office', 'EUR')`,
        );
      });
      // Unmarked repeats are only stored before the unique index is built.
      await client.unsafe("DROP INDEX public.invoices_seller_number_uidx");
      await client.unsafe(
        `INSERT INTO invoices (id, organization_id, workspace_id, seller_profile_id, invoice_number, invoice_date, currency, status, finalized_at, settlement_snapshotted_at) VALUES ('${ID}', 'org', '${WORKSPACE_ID}', '${ID_3}', 'inv-1', '2026-09-30', 'EUR', 'finalized', '2026-09-30T11:00:00Z', '2026-09-30T11:00:00Z'), ('${ID_2}', 'org', '${WORKSPACE_ID}', '${ID_3}', 'INV-1', '2026-09-30', 'EUR', 'finalized', '2026-09-30T10:00:00Z', '2026-09-30T10:00:00Z')`,
      );
    },
    writerLock: { id: ID, table: "invoices" },
  },
  "client-invoice-tenant-key": {
    kind: "no-row-work",
    tables: ["invoices"],
    snapshot: async (client) => await snapshotRows(client, ["invoices"]),
    seed: async (client) => {
      await withInvoice(client);
      await exec(client, [
        `ALTER TABLE public.invoices DROP CONSTRAINT invoices_original_organization_fk`,
        `ALTER TABLE public.invoices DROP CONSTRAINT invoices_id_org_unique`,
        `CREATE UNIQUE INDEX invoices_id_org_unique ON public.invoices USING btree (id, organization_id)`,
      ]);
    },
  },
  "client-invoice-clients": {
    kind: "row-work",
    ...repairedWhen(
      "client-invoice-clients",
      `SELECT client_id IS NOT DISTINCT FROM '${CONTACT_ID}' AS repaired FROM invoices WHERE id = $1`,
    ),
    seed: async (client) => {
      await withClient(client);
      // The matter gains its client after the invoices: the legacy shape, past every guard.
      await exec(client, [
        FIXTURE_WORKSPACE,
        FIXTURE_INVOICE,
        `INSERT INTO invoices (id, organization_id, workspace_id, invoice_number, invoice_date, currency, status) VALUES ('${ID_2}', 'org', '${WORKSPACE_ID}', 'INV-2', '2026-09-30', 'EUR', 'draft')`,
        `UPDATE workspaces SET client_id = '${CONTACT_ID}' WHERE id = '${WORKSPACE_ID}'`,
      ]);
    },
    writerLock: { id: ID, table: "invoices" },
  },
  invoices_workspace_id_workspaces_id_fkey: invoiceFkSeed(
    "invoices_workspace_id_workspaces_id_fkey",
  ),
  invoices_workspace_organization_fk: invoiceFkSeed(
    "invoices_workspace_organization_fk",
  ),
  invoice_lines_workspace_id_workspaces_id_fk: invoiceLineSeed(
    "invoice_lines_workspace_id_workspaces_id_fk",
  ),
  invoice_lines_workspace_organization_fk: invoiceLineSeed(
    "invoice_lines_workspace_organization_fk",
  ),
  invoice_lines_amount_credit_source_check: invoiceLineSeed(
    "invoice_lines_amount_credit_source_check",
    AMOUNT_CREDIT_INVOICE_LINES_INSERT,
    2,
  ),
  invoice_lines_amount_credited_line_fk: invoiceLineSeed(
    "invoice_lines_amount_credited_line_fk",
    AMOUNT_CREDIT_INVOICE_LINES_INSERT,
    2,
  ),
  invoice_lines_credited_line_fk: invoiceLineSeed(
    "invoice_lines_credited_line_fk",
    CREDITED_INVOICE_LINES_INSERT,
    2,
  ),
  invoice_lines_source_check: invoiceLineSeed(
    "invoice_lines_source_check",
    CREDITED_INVOICE_LINES_INSERT,
    2,
  ),
  invoice_lines_source_reference_check: invoiceLineSeed(
    "invoice_lines_source_reference_check",
    CREDITED_INVOICE_LINES_INSERT,
    2,
  ),
  invoices_scope_check: clientInvoiceSeed("invoices_scope_check"),
  // The validating session sets no organization; contacts force row security.
  invoices_client_id_contacts_id_fk: clientInvoiceSeed(
    "invoices_client_id_contacts_id_fk",
  ),
  invoices_client_organization_fk: clientInvoiceSeed(
    "invoices_client_organization_fk",
  ),
  invoices_original_organization_fk: noRowSeed(
    "invoices",
    "invoices_original_organization_fk",
    `INSERT INTO invoices (id, organization_id, workspace_id, invoice_number, invoice_date, currency, status, document_type, original_invoice_id) VALUES ('${ID}', 'org', '${WORKSPACE_ID}', 'INV-1', '2026-09-30', 'EUR', 'draft', 'invoice', NULL), ('${ID_2}', 'org', '${WORKSPACE_ID}', 'CN-1', '2026-09-30', 'EUR', 'draft', 'credit_note', '${ID}')`,
    { rows: 2 },
  ),
  invoice_lines_recorded_snapshot_check: invoiceLineSeed(
    "invoice_lines_recorded_snapshot_check",
    `INSERT INTO invoice_lines (id, organization_id, workspace_id, invoice_id, position, description, quantity, unit_price, vat_rate_bps, vat_treatment, net_amount, vat_amount, gross_amount, source, recorded_description, recorded_quantity, recorded_unit_price, recorded_net_amount) VALUES ('${ID_2}', 'org', '${WORKSPACE_ID}', '${ID}', 0, 'Line', 1, 100, 0, 'exempt', 100, 0, 100, 'manual', 'Recorded', 1, 100, 100)`,
  ),
  time_entries_workspace_id_workspaces_id_fkey: timeEntryFkSeed(
    "time_entries_workspace_id_workspaces_id_fkey",
  ),
  time_entries_workspace_organization_fk: timeEntryFkSeed(
    "time_entries_workspace_organization_fk",
  ),
  expenses_workspace_id_workspaces_id_fkey: expenseFkSeed(
    "expenses_workspace_id_workspaces_id_fkey",
  ),
  expenses_workspace_organization_fk: expenseFkSeed(
    "expenses_workspace_organization_fk",
  ),
  case_law_matter_links_decision_id_case_law_decisions_id_fkey: typedNoRowSeed(
    caseLawMatterLinks,
    "case_law_matter_links_decision_id_case_law_decisions_id_fkey",
    {
      id: toSafeId(ID),
      decisionId: toSafeId(ID_2),
      workspaceId: toSafeId(WORKSPACE_ID),
      note: "Cited in the appeal",
      linkedBy: "user",
    },
    { parents: withCaseLawLinkParents },
  ),
  case_law_corpus_pack_refs_kind_values: typedNoRowSeed(
    caseLawCorpusPackRefs,
    "case_law_corpus_pack_refs_kind_values",
    {
      decisionId: toSafeId(ID_2),
      kind: "raw",
      packKey: "legal-corpus/packs/jurisdiction=CZE/ruling.stlpack",
      location: `pack:legal-corpus/packs/jurisdiction=CZE/ruling.stlpack@0+16#${"a".repeat(64)}`,
    },
  ),
  case_law_bulk_load_exceptions_kind_values: typedNoRowSeed(
    caseLawBulkLoadExceptions,
    "case_law_bulk_load_exceptions_kind_values",
    {
      sourceId: toSafeId(ID),
      runId: "fixture-run",
      shardId: "fixture-shard",
      lineFile: "decisions",
      line: 0,
      sourceDocumentId: "fixture-document",
      kind: "field-overlong",
    },
    { ingestion: true },
  ),
  case_law_bulk_load_shards_counts: bulkLoadShardSeed(
    "case_law_bulk_load_shards_counts",
  ),
  case_law_bulk_load_shards_writes: bulkLoadShardSeed(
    "case_law_bulk_load_shards_writes",
  ),
  case_law_decision_identifiers_type_values:
    EARLIER_NOT_VALID_ROWS.case_law_decision_identifiers(
      "case_law_decision_identifiers_type_values",
    ),
  case_law_decisions_case_number_type_values:
    EARLIER_NOT_VALID_ROWS.case_law_decisions(
      "case_law_decisions_case_number_type_values",
    ),
  case_law_index_jobs_erasure_reason_values: typedNoRowSeed(
    caseLawIndexJobs,
    "case_law_index_jobs_erasure_reason_values",
    {
      id: toSafeId(ID),
      decisionId: toSafeId(ID_2),
      operation: "redact",
      status: "succeeded",
      erasureReason: "import_rollback",
    },
  ),
  case_law_index_jobs_removal_shape: typedNoRowSeed(
    caseLawIndexJobs,
    "case_law_index_jobs_removal_shape",
    {
      id: toSafeId(ID),
      decisionId: toSafeId(ID_2),
      operation: "remove",
      status: "succeeded",
      runId: toSafeId(ID_3),
      erasureJobId: toSafeId(ID_3),
    },
  ),
  case_law_reconciliation_items_parser_brake_complete: typedNoRowSeed(
    caseLawReconciliationItems,
    "case_law_reconciliation_items_parser_brake_complete",
    {
      id: toSafeId(ID),
      sourceId: toSafeId(ID_2),
      slice: "2026-01",
      identityKey: "document:fixture",
      payload: { documentId: "fixture" },
      status: "owed",
      parserBrakeReason: "docx-brake:memory",
      parserBrakeAttempts: 1,
      parserBrakeVersion: "folio-core@0.110.1+w1+m768+t45+o64",
      parserBrakeSha256: "a".repeat(64),
    },
  ),
  case_law_reconciliation_items_status_values: typedNoRowSeed(
    caseLawReconciliationItems,
    "case_law_reconciliation_items_status_values",
    {
      id: toSafeId(ID),
      sourceId: toSafeId(ID_2),
      slice: "2026-01",
      identityKey: "document:fixture",
      payload: { documentId: "fixture" },
      status: "owed",
    },
  ),
  case_law_reread_items_prior_keys_match_state: typedNoRowSeed(
    caseLawRereadItems,
    "case_law_reread_items_prior_keys_match_state",
    {
      runId: toSafeId(ID_2),
      seq: 1,
      decisionId: toSafeId(ID_3),
      inputDigest: "fixture-input",
      outputDigest: "fixture-output",
      state: "pending",
    },
    {
      parents: async (client) => {
        await exec(client, [
          FIXTURE_CASE_LAW_SOURCE,
          `INSERT INTO case_law_reread_runs (id, source_id, listed_count, parser_version) VALUES ('${ID_2}', '${ID}', 1, 1)`,
        ]);
      },
    },
  ),
  case_law_reread_runs_status_values: typedNoRowSeed(
    caseLawRereadRuns,
    "case_law_reread_runs_status_values",
    {
      id: toSafeId(ID_2),
      sourceId: toSafeId(ID),
      listedCount: 0,
      parserVersion: 1,
      status: "stopped",
      stopReason: "technical",
    },
    {
      parents: async (client) => {
        await exec(client, [FIXTURE_CASE_LAW_SOURCE]);
      },
    },
  ),
  case_law_identifier_retry_shape: noRowSeed(
    "case_law_decision_identifier_backfills",
    "case_law_identifier_retry_shape",
    "INSERT INTO case_law_decision_identifier_backfills (version, verification_retry_count, verification_retry_after) VALUES ('fixture', 3, now())",
  ),
  case_law_replay_batches_failure_code_check: noRowSeed(
    "case_law_replay_batches",
    "case_law_replay_batches_failure_code_check",
    `INSERT INTO case_law_replay_batches (id, source_id, first_decision_id, last_decision_id, parser_version_to, budget_day, status, attempted, failed, gate_verdict, failure_code, failure_message_class) VALUES ('fixture', '${ID}', '${ID_2}', '${ID_2}', 2, current_date, 'failed', 1, 1, '{}', 'lost-citations', 'citation-loss')`,
    {
      parents: async (client) => {
        await exec(client, [FIXTURE_CASE_LAW_SOURCE]);
      },
    },
  ),
  case_law_replay_blocked_reason_check: noRowSeed(
    "case_law_replay_blocked",
    "case_law_replay_blocked_reason_check",
    `INSERT INTO case_law_replay_blocked (source_id, decision_id, source_raw_s3_key, parser_version_to, outcome, reason, detail) VALUES ('${ID}', '${ID_2}', 'fixture/raw', 2, 'rejected', 'unsettled-document', 'unsettled')`,
    {
      parents: async (client) => {
        await exec(client, [FIXTURE_CASE_LAW_SOURCE]);
      },
    },
  ),
  case_law_sources_stored_total_last_outcome_pair: noRowSeed(
    "case_law_sources",
    "case_law_sources_stored_total_last_outcome_pair",
    `INSERT INTO case_law_sources (id, adapter_key, name, stored_total_last_outcome, stored_total_last_outcome_since) VALUES ('${ID}', 'cz-regional', 'Source', 'held_gate', now())`,
    { parents: withoutMigratedSources },
  ),
  case_law_ingestion_events_pause_reason_valid: noRowSeed(
    "case_law_ingestion_events",
    "case_law_ingestion_events_pause_reason_valid",
    PAUSED_INGESTION_EVENT,
    {
      parents: async (client) => {
        await exec(client, [FIXTURE_CASE_LAW_SOURCE]);
      },
    },
  ),
  case_law_sources_stored_total_last_outcome_allowed: noRowSeed(
    "case_law_sources",
    "case_law_sources_stored_total_last_outcome_allowed",
    `INSERT INTO case_law_sources (id, adapter_key, name, stored_total_last_outcome, stored_total_last_outcome_since) VALUES ('${ID}', 'cz-regional', 'Source', 'refreshed', now())`,
    { parents: withoutMigratedSources },
  ),
  organization_settings_ai_billing_drafts_mode_check: noRowSeed(
    "organization_settings",
    "organization_settings_ai_billing_drafts_mode_check",
    `INSERT INTO organization_settings (id, organization_id, ai_billing_drafts_mode) VALUES ('${ID}', 'org', 'enabled')`,
  ),
  contacts_time_billing_format_check: contactNoRowSeed(
    "contacts_time_billing_format_check",
    `INSERT INTO contacts (id, organization_id, type, display_name, time_billing_format) VALUES ('${ID}', 'org', 'person', 'Contact', 'ledes')`,
  ),
  organization_access_states_shape: noRowSeed(
    "organization_access_states",
    "organization_access_states_shape",
    `INSERT INTO organization_access_states (organization_id, state, origin, evaluation_started_at, evaluation_ends_at) VALUES ('${ID}', 'evaluation_period', 'creation', now(), now() + interval '1 day')`,
  ),
  legal_reader_annotations_matter_document_shape: annotationNoRowSeed(
    "legal_reader_annotations_matter_document_shape",
  ),
  legal_reader_annotations_library_edition_shape: annotationNoRowSeed(
    "legal_reader_annotations_library_edition_shape",
  ),
  legal_reader_annotations_library_section_fk: annotationNoRowSeed(
    "legal_reader_annotations_library_section_fk",
  ),
  legal_reader_answer_messages_error_code_values: noRowSeed(
    "legal_reader_answer_messages",
    "legal_reader_answer_messages_error_code_values",
    `INSERT INTO legal_reader_answer_messages (id, answer_id, role, content, status, sequence, error_code) VALUES ('${ID_2}', '${ID}', 'assistant', 'Answer', 'failed', 1, 'internal')`,
    {
      // The message's row policy reads its answer.
      parents: async (client) => {
        await exec(client, [FIXTURE_ORGANIZATION, FIXTURE_USER]);
        await withoutFixtureGuards(
          client,
          ["legal_reader_answers"],
          async () => {
            await withFixtureAuthor(client, async (scoped) => {
              await scoped.unsafe(
                `INSERT INTO legal_reader_answers (id, organization_id, user_id, decision_id, kind, paragraph_id, quote, start_offset, end_offset) VALUES ('${ID}', 'org', 'user', '${ID_3}', 'ask', 'p-1', 'words', 0, 5)`,
              );
            });
          },
        );
      },
      scoped: true,
    },
  ),
  legislation_documents_binding_status_values:
    EARLIER_NOT_VALID_ROWS.legislation_documents(
      "legislation_documents_binding_status_values",
    ),
  legislation_documents_expression_kind_values:
    EARLIER_NOT_VALID_ROWS.legislation_documents(
      "legislation_documents_expression_kind_values",
    ),
  legislation_documents_applicability_dates_shape:
    EARLIER_NOT_VALID_ROWS.legislation_documents(
      "legislation_documents_applicability_dates_shape",
    ),
  legislation_documents_validity_end_dates_shape:
    EARLIER_NOT_VALID_ROWS.legislation_documents(
      "legislation_documents_validity_end_dates_shape",
    ),
  legislation_documents_window_disposition_basis_pairing_taken_down:
    EARLIER_NOT_VALID_ROWS.legislation_documents(
      "legislation_documents_window_disposition_basis_pairing",
    ),
  legislation_documents_wording_publication_shape:
    EARLIER_NOT_VALID_ROWS.legislation_documents(
      "legislation_documents_wording_publication_shape",
    ),
  system_audit_runs_changed_ids_check: noRowSeed(
    "system_audit_runs",
    "system_audit_runs_changed_ids_check",
    `INSERT INTO system_audit_runs (id, actor, subject, counts, changed_ids) VALUES ('${ID}', 'system:legislation-window-close', '${ID_2}', '{"closedVersions":1}', ARRAY['${ID_3}']::uuid[])`,
  ),
  legislation_matter_links_document_fk: legislationLinkSeed(
    "legislation_matter_links_document_fk",
  ),
  legislation_matter_links_workspace_id_workspaces_id_fkey: legislationLinkSeed(
    "legislation_matter_links_workspace_id_workspaces_id_fkey",
  ),
  legislation_matter_links_linked_by_user_id_fkey: legislationLinkSeed(
    "legislation_matter_links_linked_by_user_id_fkey",
  ),
  rate_entries_activity_code_id_billing_codes_id_fk: noRowSeed(
    "rate_entries",
    "rate_entries_activity_code_id_billing_codes_id_fk",
    RATE_ENTRY_INSERT,
    {
      parents: async (client) => {
        await withoutFixtureGuards(client, ["billing_codes"], async () => {
          await client.unsafe(
            `INSERT INTO billing_codes (id, organization_id, workspace_id, type, code, label) VALUES ('${ID_3}', 'org', '${WORKSPACE_ID}', 'activity', 'A101', 'Activity')`,
          );
        });
      },
    },
  ),
  billing_codes_scope_owner_check: noRowSeed(
    "billing_codes",
    "billing_codes_scope_owner_check",
    `INSERT INTO billing_codes (id, organization_id, workspace_id, type, code, label) VALUES ('${ID}', 'org', '${WORKSPACE_ID}', 'task', 'T1', 'Task')`,
  ),
  rate_tables_scope_owner_check: noRowSeed(
    "rate_tables",
    "rate_tables_scope_owner_check",
    `INSERT INTO rate_tables (id, organization_id, workspace_id, name, currency) VALUES ('${ID}', 'org', '${WORKSPACE_ID}', 'Standard', 'CZK')`,
  ),
  rate_tables_client_id_contacts_id_fk: clientCardSeed(
    "rate_tables_client_id_contacts_id_fk",
  ),
  rate_tables_client_organization_fk: clientCardSeed(
    "rate_tables_client_organization_fk",
  ),
  billing_arrangements_mode_caps_check: billingArrangementSeed(
    "billing_arrangements_mode_caps_check",
    `INSERT INTO billing_arrangements (workspace_id, organization_id, mode, currency, flat_fee_amount) VALUES ('${WORKSPACE_ID}', 'org', 'flat_fee', 'EUR', 100)`,
  ),
  billing_arrangements_minute_crossing_check: billingArrangementSeed(
    "billing_arrangements_minute_crossing_check",
    `INSERT INTO billing_arrangements (workspace_id, organization_id, mode, currency, minute_threshold_state, minute_cap_state) VALUES ('${WORKSPACE_ID}', 'org', 'hourly', 'EUR', 'below', 'above')`,
  ),
  user_email_undeliverable_check: noRowSeed(
    "user",
    "user_email_undeliverable_check",
    `INSERT INTO "user" (id, name, email, email_undeliverable_address, email_undeliverable_reason, email_undeliverable_at) VALUES ('user', 'User', 'user@example.invalid', 'user@example.invalid', 'hard_bounce', now())`,
  ),
  user_locale_supported_check: noRowSeed(
    "user",
    "user_locale_supported_check",
    `INSERT INTO "user" (id, name, email, locale) VALUES ('user', 'User', 'user@example.invalid', 'cs')`,
  ),
  time_entries_internal_shape_check: noRowSeed(
    "time_entries",
    "time_entries_internal_shape_check",
    `INSERT INTO time_entries (id, organization_id, activity_group, date_worked, timezone_id, duration_minutes, billed_minutes, rate_at_entry, currency, narrative, billable, no_charge, status) VALUES ('${ID}', 'org', 'internal', '2026-09-30', 'Europe/Prague', 60, 0, 0, 'XXX', 'Internal work', false, false, 'draft')`,
  ),
  usage_events_action_type_domain: noRowSeed(
    "usage_events",
    "usage_events_action_type_domain",
    USAGE_EVENT_INSERT,
  ),
  search_projection_repair_kind_values_check: noRowSeed(
    "search_projection_repair_queue",
    "search_projection_repair_kind_values_check",
    `INSERT INTO search_projection_repair_queue (kind, source_id, organization_id, revision) VALUES ('entity', '${ID}', 'org', '${ID_2}')`,
  ),
  desktop_edit_sessions_close_reason_check: noRowSeed(
    "desktop_edit_sessions",
    "desktop_edit_sessions_close_reason_check",
    KEPT_DRAFT_INSERT,
  ),
  desktop_edit_sessions_document_check: noRowSeed(
    "desktop_edit_sessions",
    "desktop_edit_sessions_document_check",
    KEPT_DRAFT_INSERT,
  ),
  desktop_edit_sessions_file_type_check: noRowSeed(
    "desktop_edit_sessions",
    "desktop_edit_sessions_file_type_check",
    KEPT_DRAFT_INSERT.replace(
      "'docx', 'Agreement.docx'",
      "'pdf', 'Agreement.pdf'",
    ),
  ),
  buffer_object_cleanup_status_check: noRowSeed(
    "buffer_object_cleanup_intents",
    "buffer_object_cleanup_status_check",
    `INSERT INTO buffer_object_cleanup_intents (id, organization_id, workspace_id, object_key, status) VALUES ('${ID}', 'org', '${WORKSPACE_ID}', 'org/${WORKSPACE_ID}/${ID_2}.docx', 'replaced_draft')`,
  ),
  notifications_kind_check: noRowSeed(
    "notifications",
    "notifications_kind_check",
    `INSERT INTO notifications (id, user_id, organization_id, kind, metadata, idempotency_key, entity_feature_gate) VALUES ('${ID}', 'user', 'org', 'announcement', '{}', 'fixture', 'open')`,
  ),
  notifications_comment_id_comments_id_fkey: noRowSeed(
    "notifications",
    "notifications_comment_id_comments_id_fkey",
    `INSERT INTO notifications (id, user_id, organization_id, kind, metadata, idempotency_key, entity_feature_gate) VALUES ('${ID}', 'user', 'org', 'announcement', '{}', 'fixture', 'open')`,
  ),
  case_law_analysis_failures_settings_failure_values: noRowSeed(
    "case_law_analysis_failures",
    "case_law_analysis_failures_settings_failure_values",
    `INSERT INTO case_law_analysis_failures (decision_id, key_tag, input_fingerprint, code, key_source, provider, settings_failure, recorded_at) VALUES ('${ID_2}', 'fixture', 'fixture', 'provider_refused', 'organization', 'google', 'provider_billing', now())`,
    {
      parents: async (client) => {
        await exec(client, [
          FIXTURE_CASE_LAW_SOURCE,
          FIXTURE_CASE_LAW_DECISION,
        ]);
      },
    },
  ),
  organization_sso_pending_member_requested_through_check: noRowSeed(
    "organization_sso_pending_member",
    "organization_sso_pending_member_requested_through_check",
    `INSERT INTO organization_sso_pending_member (id, organization_id, user_id, email, requested_through, reason) VALUES ('request', 'org', 'user', 'user@example.invalid', 'company_sign_in', 'admin_approval')`,
  ),
  comments_thread_fk: noRowSeed(
    "comments",
    "comments_thread_fk",
    FIXTURE_THREAD_COMMENT,
    {
      parents: withFixtureMessage,
    },
  ),
  comments_parent_check: noRowSeed(
    "comments",
    "comments_parent_check",
    FIXTURE_THREAD_COMMENT,
    {
      parents: withFixtureMessage,
    },
  ),
  comment_mentions_comment_id_fk: noRowSeed(
    "comment_mentions",
    "comment_mentions_comment_id_fk",
    `INSERT INTO comment_mentions (id, comment_id, user_id, start, "end", entity_feature_gate) VALUES ('${ID}', '${ID_3}', 'user', 0, 4, 'open')`,
    {
      parents: async (client) => {
        await withFixtureMessage(client);
        await client.unsafe(FIXTURE_THREAD_COMMENT);
      },
    },
  ),
  notifications_entity_type_check: noRowSeed(
    "notifications",
    "notifications_entity_type_check",
    `INSERT INTO notifications (id, user_id, organization_id, kind, metadata, idempotency_key, entity_type, entity_id, entity_feature_gate) VALUES ('${ID}', 'user', 'org', 'task_assigned', '{}', 'fixture', 'task', '${ID_2}', 'open')`,
  ),
  "invoice-sent-at": {
    kind: "row-work",
    ...repairedWhen(
      "invoice-sent-at",
      "SELECT sent_at IS NOT DISTINCT FROM updated_at AS repaired FROM invoices WHERE id = $1",
    ),
    seed: async (client) => {
      await withMatter(client);
      await client.unsafe(
        `INSERT INTO invoices (id, organization_id, workspace_id, invoice_number, invoice_date, currency, status) VALUES ('${ID}', 'org', '${WORKSPACE_ID}', 'INV-1', '2026-09-30', 'EUR', 'sent'), ('${ID_2}', 'org', '${WORKSPACE_ID}', 'INV-2', '2026-09-30', 'EUR', 'sent')`,
      );
    },
    writerLock: { id: ID, table: "invoices" },
  },
  "invoice-legacy-payments": {
    kind: "row-work",
    ...repairedWhen(
      "invoice-legacy-payments",
      "SELECT EXISTS (SELECT 1 FROM invoice_payments payment WHERE payment.invoice_id = $1 AND payment.origin = 'legacy' AND payment.amount = 12300 AND payment.method = 'other' AND payment.recorded_by IS NULL) AS repaired",
    ),
    seed: async (client) => {
      await withMatter(client);
      await client.unsafe(
        `INSERT INTO invoices (id, organization_id, workspace_id, invoice_number, invoice_date, currency, status, total_amount, paid_at) VALUES ('${ID}', 'org', '${WORKSPACE_ID}', 'INV-1', '2026-09-30', 'EUR', 'paid', 12300, now()), ('${ID_2}', 'org', '${WORKSPACE_ID}', 'INV-2', '2026-09-30', 'EUR', 'paid', 12300, now())`,
      );
    },
    writerLock: { id: ID, table: "invoices" },
  },
  contacts_external_ref_check: contactNoRowSeed(
    "contacts_external_ref_check",
    `INSERT INTO contacts (id, organization_id, type, display_name, ${EXTERNAL_REF_COLUMNS}) VALUES ('${ID}', 'org', 'person', 'Contact', ${EXTERNAL_REF_VALUES})`,
  ),
  workspaces_external_ref_check: noRowSeed(
    "workspaces",
    "workspaces_external_ref_check",
    `INSERT INTO workspaces (id, organization_id, name, reference, ${EXTERNAL_REF_COLUMNS}) VALUES ('${WORKSPACE_ID}', 'org', 'Matter', 'M-1', ${EXTERNAL_REF_VALUES})`,
  ),
  workspaces_visibility_check: noRowSeed(
    "workspaces",
    "workspaces_visibility_check",
    `INSERT INTO workspaces (id, organization_id, name, reference, visibility) VALUES ('${WORKSPACE_ID}', 'org', 'Matter', 'M-1', 'all_members')`,
  ),
  time_entries_external_ref_check: noRowSeed(
    "time_entries",
    "time_entries_external_ref_check",
    `INSERT INTO time_entries (id, organization_id, workspace_id, date_worked, timezone_id, duration_minutes, billed_minutes, rate_at_entry, currency, narrative, ${EXTERNAL_REF_COLUMNS}) VALUES ('${ID}', 'org', '${WORKSPACE_ID}', '2026-09-30', 'Europe/Prague', 60, 60, 100, 'EUR', 'Work', ${EXTERNAL_REF_VALUES})`,
  ),
  expenses_external_ref_check: noRowSeed(
    "expenses",
    "expenses_external_ref_check",
    `INSERT INTO expenses (id, organization_id, workspace_id, matter_id, date_incurred, amount, currency, category, description, ${EXTERNAL_REF_COLUMNS}) VALUES ('${ID}', 'org', '${WORKSPACE_ID}', '${ID_2}', '2026-09-30', 100, 'EUR', 'other', 'Expense', ${EXTERNAL_REF_VALUES})`,
  ),
  invoices_external_ref_check: noRowSeed(
    "invoices",
    "invoices_external_ref_check",
    `INSERT INTO invoices (id, organization_id, workspace_id, invoice_number, invoice_date, currency, status, ${EXTERNAL_REF_COLUMNS}) VALUES ('${ID}', 'org', '${WORKSPACE_ID}', 'INV-1', '2026-09-30', 'EUR', 'draft', ${EXTERNAL_REF_VALUES})`,
  ),
  correspondence_external_ref_check: correspondenceSeed(
    "correspondence_external_ref_check",
    `INSERT INTO correspondence (${EMAIL_COLUMNS}, ${EXTERNAL_REF_COLUMNS}) VALUES (${EMAIL_VALUES}, ${EXTERNAL_REF_VALUES})`,
  ),
  "document-review-finding-decisions": {
    kind: "row-work",
    ...repairedWhen(
      "document-review-finding-decisions",
      "SELECT EXISTS (SELECT 1 FROM document_review_finding_decisions event WHERE event.finding_id = $1 AND event.decision = 'accepted' AND event.actor_id = 'user') AS repaired",
    ),
    seed: async (client) => {
      await exec(client, [
        FIXTURE_ORGANIZATION,
        FIXTURE_USER,
        FIXTURE_WORKSPACE,
      ]);
      await withoutFixtureGuards(
        client,
        ["document_review_findings"],
        async () => {
          await client.unsafe(
            `INSERT INTO document_review_findings (id, organization_id, workspace_id, run_id, entity_id, file_field_id, entity_version_id, position_id, payload, position_title, decision, decided_by, decided_at) SELECT finding_id, 'org', '${WORKSPACE_ID}', '${ID_3}', '${ID_3}', '${ID_3}', '${ID_3}', finding_id, '{}', 'Position', 'accepted', 'user', now() FROM unnest(ARRAY['${ID}', '${ID_2}']::uuid[]) AS finding_id`,
          );
        },
      );
    },
    writerLock: { id: ID, table: "document_review_findings" },
  },
  "legal-list-source-decisions": {
    kind: "row-work",
    ...repairedWhen(
      "legal-list-source-decisions",
      "SELECT EXISTS (SELECT 1 FROM legal_list_item_source_decisions event WHERE event.source_id = $1 AND event.decision = 'accepted' AND event.actor_id = 'user') AS repaired",
    ),
    seed: async (client) => {
      await exec(client, [
        FIXTURE_ORGANIZATION,
        FIXTURE_USER,
        FIXTURE_WORKSPACE,
      ]);
      await withoutFixtureGuards(
        client,
        ["legal_list_item_sources"],
        async () => {
          await client.unsafe(
            `INSERT INTO legal_list_item_sources (id, workspace_id, list_id, item_entity_id, source_entity_id, source_entity_version_id, locator, verification_status, verified_by, verified_at, entity_feature_gate) SELECT source_id, '${WORKSPACE_ID}', '${ID_3}', '${ID_3}', '${ID_3}', '${ID_3}', '{}', 'verified', 'user', now(), 'open' FROM unnest(ARRAY['${ID}', '${ID_2}']::uuid[]) AS source_id`,
          );
        },
      );
    },
    writerLock: { id: ID, table: "legal_list_item_sources" },
  },
  "case-law-sitemap-packing-enrollment": {
    kind: "row-work",
    ...repairedWhen(
      SITEMAP_ENROLLMENT,
      "SELECT cursor IS NOT DISTINCT FROM 'complete' AND EXISTS (SELECT 1 FROM case_law_sitemap_changes WHERE country = 'CZE' AND year = '*' AND month = '*') AS repaired FROM database_backfill_states WHERE name = $1",
    ),
    seed: async (client) => {
      await exec(client, [
        SITEMAP_SHARD_INSERT,
        `UPDATE database_backfill_states SET cursor = NULL WHERE name = '${SITEMAP_ENROLLMENT}'`,
      ]);
    },
    // The repair serializes its batches on this checkpoint.
    writerLock: {
      column: "name",
      id: SITEMAP_ENROLLMENT,
      table: "database_backfill_states",
    },
  },
  "case-law-sitemap-range-enrollment": {
    kind: "row-work",
    ...repairedWhen(
      SITEMAP_RANGE_ENROLLMENT,
      "SELECT cursor IS NOT DISTINCT FROM 'complete' AND EXISTS (SELECT 1 FROM case_law_sitemap_changes WHERE country = 'CZE' AND year = '*' AND month = '*') AS repaired FROM database_backfill_states WHERE name = $1",
    ),
    seed: async (client) => {
      await exec(client, [
        SITEMAP_SHARD_INSERT,
        `UPDATE database_backfill_states SET cursor = NULL WHERE name = '${SITEMAP_RANGE_ENROLLMENT}'`,
      ]);
    },
    // The repair serializes its batches on this checkpoint.
    writerLock: {
      column: "name",
      id: SITEMAP_RANGE_ENROLLMENT,
      table: "database_backfill_states",
    },
  },
  "case-law-population-counts": {
    kind: "row-work",
    ...repairedWhen(
      "case-law-population-counts",
      "SELECT EXISTS (SELECT 1 FROM case_law_population_projections projection WHERE projection.decision_id = $1) AS repaired",
    ),
    seed: async (client) => {
      await client.unsafe(
        `INSERT INTO case_law_sources (id, adapter_key, name) VALUES ('${ID_3}', 'cz-regional', 'Source')`,
      );
      await withoutFixtureGuards(client, ["case_law_decisions"], async () => {
        await client.unsafe(
          `INSERT INTO case_law_decisions (id, source_id, case_number, court, country, language) VALUES ('${ID}', '${ID_3}', '1', 'Court', 'CZE', 'cs'), ('${ID_2}', '${ID_3}', '2', 'Court', 'CZE', 'cs')`,
        );
      });
      await client.unsafe(
        "UPDATE case_law_population_seed_state SET phase = 'scan', cursor = NULL, source_id = NULL WHERE slot = 0",
      );
    },
    writerLock: { id: ID, table: "case_law_decisions" },
  },
  "citation-identifier-match-key": {
    kind: "row-work",
    ...repairedWhen(
      "citation-identifier-match-key",
      "SELECT identifier_match_key IS NOT DISTINCT FROM '21 Cdo 1234/19' AS repaired FROM case_law_citations WHERE id = $1",
    ),
    seed: async (client) => {
      // A citation stored before its key existed: the key's trigger pauses
      // while the row is written, so the row waits for the repair.
      await withoutFixtureGuards(client, ["case_law_citations"], async () => {
        await client.unsafe(
          `INSERT INTO case_law_citations (id, citing_decision_id, citation_text, citation_key) VALUES ('${ID}', '${ID_2}', '21 Cdo 1234/2019', '21 Cdo 1234/2019')`,
        );
      });
    },
    writerLock: { id: ID, table: "case_law_citations" },
  },
  "case-law-uohs-instance": {
    kind: "row-work",
    ...repairedWhen(
      "case-law-uohs-instance",
      "SELECT metadata ? 'decisionInstance' AS repaired FROM case_law_decisions WHERE id = $1",
    ),
    seed: async (client) => {
      // An upgraded database: no pass recorded yet, and listing-only ÚOHS
      // decisions stored before the typed instance, each record stating one.
      await exec(client, [
        "DELETE FROM public.database_backfill_states WHERE name = 'case-law-uohs-instance-observed'",
        `INSERT INTO case_law_sources (id, adapter_key, name) VALUES ('${ID_3}', 'cz-uohs', 'Source')`,
      ]);
      await withoutFixtureGuards(client, ["case_law_decisions"], async () => {
        await client.unsafe(
          `INSERT INTO case_law_decisions (id, source_id, case_number, court, country, language, metadata) VALUES ('${ID}', '${ID_3}', '1', 'ÚOHS', 'CZE', 'cs', '{"instance":["https://uohs.gov.cz/cs/ciselniky/instance/1.html"],"_stellaPartialObservation":{"isListingOnly":true}}'::jsonb), ('${ID_2}', '${ID_3}', '2', 'ÚOHS', 'CZE', 'cs', '{"instance":["https://uohs.gov.cz/cs/ciselniky/instance/2.html"],"_stellaPartialObservation":{"isListingOnly":true}}'::jsonb)`,
        );
      });
    },
    writerLock: { id: ID, table: "case_law_decisions" },
  },
  "case-law-decision-retirement": {
    kind: "row-work",
    ...repairedWhen(
      "case-law-decision-retirement",
      "SELECT retired_at IS NOT NULL AS repaired FROM case_law_decisions WHERE id = $1",
    ),
    seed: async (client) => {
      // An upgraded database: two decisions an alias named before the
      // retirement mark existed, so the alias triggers never marked them.
      await exec(client, [
        `INSERT INTO case_law_sources (id, adapter_key, name) VALUES ('${ID_3}', 'retirement-source', 'Source')`,
      ]);
      await withoutFixtureGuards(
        client,
        ["case_law_decisions", "case_law_decision_aliases"],
        async () => {
          await exec(client, [
            `INSERT INTO case_law_decisions (id, source_id, case_number, court, country, language) VALUES ('${ID}', '${ID_3}', '1', 'Court', 'CZE', 'cs'), ('${ID_2}', '${ID_3}', '2', 'Court', 'CZE', 'cs'), ('${ENTITY_ID}', '${ID_3}', '3', 'Court', 'CZE', 'cs')`,
            `INSERT INTO case_law_decision_aliases (retired_decision_id, canonical_decision_id, pair_kind) VALUES ('${ID}', '${ENTITY_ID}', 'republished'), ('${ID_2}', '${ENTITY_ID}', 'republished')`,
          ]);
        },
      );
    },
    writerLock: { id: ID, table: "case_law_decisions" },
  },
  "case-law-citation-rule-state": {
    kind: "row-work",
    ...repairedWhen(
      "case-law-citation-rule-state",
      "SELECT resolution_rule_id IS NULL AS repaired FROM case_law_citations WHERE id = $1",
    ),
    seed: async (client) => {
      // An upgraded database: the CHECK not installed yet, no walk begun, and
      // an unmatched citation still carrying the rule of an earlier match.
      await exec(client, [
        'ALTER TABLE case_law_citations DROP CONSTRAINT IF EXISTS "citations_resolution_rule_requires_resolved"',
        "DELETE FROM database_backfill_states WHERE name = 'case-law-citation-rule-state'",
      ]);
      await withoutFixtureGuards(client, ["case_law_citations"], async () => {
        await client.unsafe(
          `INSERT INTO case_law_citations (id, citing_decision_id, citation_text, resolution_status, resolution_rule_id) VALUES ('${ID}', '${ID_2}', '1 As 1/2026', 'unmatched', 'unique-key')`,
        );
      });
    },
    writerLock: { id: ID, table: "case_law_citations" },
  },
  case_law_source_string_config: {
    kind: "row-work",
    ...repairedWhen(
      "case_law_source_string_config",
      "SELECT jsonb_typeof(config) = 'object' AS repaired FROM case_law_sources WHERE id = $1",
    ),
    seed: async (client) => {
      await client.unsafe(
        `INSERT INTO case_law_sources (id, adapter_key, name, config) VALUES ('${ID}', 'cz-regional', 'Writer source', '"{}"'::jsonb), ('${ID_2}', 'cz-regional-2', 'Repair source', '"{}"'::jsonb)`,
      );
    },
    writerLock: { id: ID, table: "case_law_sources" },
  },
  case_law_sources_reported_total_unreadable_pair: noRowSeed(
    "case_law_sources",
    "case_law_sources_reported_total_unreadable_pair",
    `INSERT INTO case_law_sources (id, adapter_key, name, reported_total_read_at, reported_total_unreadable_since, reported_total_error_tag) VALUES ('${ID}', 'cz-regional', 'Source', now(), now(), 'SourceTotalReadError')`,
    { parents: withoutMigratedSources },
  ),
  correspondence_drop_logs_reason_check: typedNoRowSeed(
    correspondenceDropLogs,
    "correspondence_drop_logs_reason_check",
    {
      id: toSafeId(ID),
      organizationId: toSafeId("org"),
      workspaceId: toSafeId(WORKSPACE_ID),
      senderAddress: "sender@example.test",
      reason: "attachment_rejected",
      receivedAt: new Date("2026-12-01T09:00:00.000Z"),
    },
    { scoped: true },
  ),
  correspondence_direction_check: correspondenceSeed(
    "correspondence_direction_check",
    CORRESPONDENCE_EMAIL,
  ),
  correspondence_channel_check: correspondenceSeed(
    "correspondence_channel_check",
    CORRESPONDENCE_EMAIL,
  ),
  correspondence_data_box_check: correspondenceSeed(
    "correspondence_data_box_check",
    CORRESPONDENCE_DATA_BOX,
  ),
  correspondence_certified_email_check: correspondenceSeed(
    "correspondence_certified_email_check",
    CORRESPONDENCE_PEC,
  ),
  docx_suggestions_edit_session_fk: noRowSeed(
    "docx_suggestions",
    "docx_suggestions_edit_session_fk",
    DOCX_SUGGESTION_INSERT,
    { parents: withFixtureEntity, scoped: true },
  ),
  docx_suggestions_state_fields_check: noRowSeed(
    "docx_suggestions",
    "docx_suggestions_state_fields_check",
    DOCX_SUGGESTION_INSERT,
    { parents: withFixtureEntity, scoped: true },
  ),
  library_citation_occurrences_origin_check: libraryCitationSeed(
    "library_citation_occurrences_origin_check",
  ),
  library_citation_occurrences_resolution_reason_check: libraryCitationSeed(
    "library_citation_occurrences_resolution_reason_check",
  ),
  organization_settings_desktop_ai_actions_check: noRowSeed(
    "organization_settings",
    "organization_settings_desktop_ai_actions_check",
    `INSERT INTO organization_settings (id, organization_id, desktop_ai_actions) VALUES ('${ID}', 'org', 'off')`,
  ),
  organization_settings_data_box_ids_check: noRowSeed(
    "organization_settings",
    "organization_settings_data_box_ids_check",
    `INSERT INTO organization_settings (id, organization_id, data_box_ids) VALUES ('${ID}', 'org', '["abc1234"]')`,
  ),
  correspondence_source_entity_workspace_fk: noRowSeed(
    "correspondence",
    "correspondence_source_entity_workspace_fk",
    CORRESPONDENCE_DATA_BOX,
    { parents: withFixtureEntity, scoped: true },
  ),
  style_sets_deletion_cleanup_attempt_count_nonnegative_check: noRowSeed(
    "style_sets",
    "style_sets_deletion_cleanup_attempt_count_nonnegative_check",
    `INSERT INTO style_sets (id, organization_id, name, file_name, s3_key, size_bytes, created_by) VALUES ('${ID}', 'org', 'House style', 'house.dotx', 'org/style-sets/house.dotx', 1, 'user')`,
  ),
  file_comparison_uploads_status_check: noRowSeed(
    "file_comparison_uploads",
    "file_comparison_uploads_status_check",
    FILE_COMPARISON_UPLOAD_INSERT,
  ),
  file_comparison_uploads_claim_check: noRowSeed(
    "file_comparison_uploads",
    "file_comparison_uploads_claim_check",
    FILE_COMPARISON_UPLOAD_INSERT,
  ),
  file_comparison_uploads_kind_check: noRowSeed(
    "file_comparison_uploads",
    "file_comparison_uploads_kind_check",
    FILE_COMPARISON_UPLOAD_INSERT,
  ),
  bilingual_translation_runs_entity_workspace_fk: noRowSeed(
    "bilingual_translation_runs",
    "bilingual_translation_runs_entity_workspace_fk",
    `INSERT INTO bilingual_translation_runs (id, organization_id, workspace_id, entity_id, file_field_id, entity_version_id, source_lang, target_lang, glossary) VALUES ('${ID}', 'org', '${WORKSPACE_ID}', '${ENTITY_ID}', '${ID_2}', '${ID_3}', 'en', 'cs', '[]')`,
    { parents: withFixtureEntity },
  ),
  document_processing_runs_kind_values_check: noRowSeed(
    "document_processing_runs",
    "document_processing_runs_kind_values_check",
    `INSERT INTO document_processing_runs (id, organization_id, workspace_id, entity_id, entity_version_id, field_id, source_file_id, source_sha256_hex, kind, request_source, entity_feature_gate) VALUES ('${ID}', 'org', '${WORKSPACE_ID}', '${ENTITY_ID}', '${ID_2}', '${ID_3}', '${ID}', repeat('a', 64), 'description', 'manual', 'open')`,
  ),
  sharepoint_file_links_sync_user_id_user_id_fkey: noRowSeed(
    "sharepoint_file_links",
    "sharepoint_file_links_sync_user_id_user_id_fkey",
    SHAREPOINT_FILE_LINK_INSERT,
    { parents: withSyncedLinkParents },
  ),
  sharepoint_file_links_mode_check: noRowSeed(
    "sharepoint_file_links",
    "sharepoint_file_links_mode_check",
    SHAREPOINT_FILE_LINK_INSERT,
    { parents: withFixtureEntity },
  ),
  sharepoint_file_links_status_check: noRowSeed(
    "sharepoint_file_links",
    "sharepoint_file_links_status_check",
    SHAREPOINT_FILE_LINK_INSERT,
    { parents: withFixtureEntity },
  ),
  sharepoint_file_links_mode_fields_check: noRowSeed(
    "sharepoint_file_links",
    "sharepoint_file_links_mode_fields_check",
    SHAREPOINT_FILE_LINK_INSERT,
    { parents: withFixtureEntity },
  ),
  sharepoint_file_links_snapshot_status_check: noRowSeed(
    "sharepoint_file_links",
    "sharepoint_file_links_snapshot_status_check",
    SHAREPOINT_FILE_LINK_INSERT,
    { parents: withFixtureEntity },
  ),
  sharepoint_file_links_status_fields_check: noRowSeed(
    "sharepoint_file_links",
    "sharepoint_file_links_status_fields_check",
    SHAREPOINT_FILE_LINK_INSERT,
    { parents: withFixtureEntity },
  ),
  sharepoint_file_links_failure_code_check: noRowSeed(
    "sharepoint_file_links",
    "sharepoint_file_links_failure_code_check",
    SHAREPOINT_FILE_LINK_INSERT,
    { parents: withFixtureEntity },
  ),
  mcp_user_connections_write_policy_check: noRowSeed(
    "mcp_user_connections",
    "mcp_user_connections_write_policy_check",
    `INSERT INTO mcp_user_connections (id, organization_id, connector_id, user_id, status) VALUES ('${ID}', 'org', '${ID_2}', 'user', 'connected')`,
    { parents: withFixtureMcpConnector },
  ),
  sharepoint_push_attempts_entity_workspace_fk: noRowSeed(
    "sharepoint_push_attempts",
    "sharepoint_push_attempts_entity_workspace_fk",
    SHAREPOINT_CREATE_ATTEMPT_INSERT,
    { parents: withFixtureEntity, scoped: true },
  ),
  sharepoint_push_attempts_content_hash_check: noRowSeed(
    "sharepoint_push_attempts",
    "sharepoint_push_attempts_content_hash_check",
    SHAREPOINT_CREATE_ATTEMPT_INSERT,
    { parents: withFixtureEntity, scoped: true },
  ),
  sharepoint_push_attempts_kind_check: noRowSeed(
    "sharepoint_push_attempts",
    "sharepoint_push_attempts_kind_check",
    SHAREPOINT_CREATE_ATTEMPT_INSERT,
    { parents: withFixtureEntity, scoped: true },
  ),
  sharepoint_push_attempts_kind_fields_check: noRowSeed(
    "sharepoint_push_attempts",
    "sharepoint_push_attempts_kind_fields_check",
    SHAREPOINT_CREATE_ATTEMPT_INSERT,
    { parents: withFixtureEntity, scoped: true },
  ),
  sharepoint_push_attempts_error_code_check: noRowSeed(
    "sharepoint_push_attempts",
    "sharepoint_push_attempts_error_code_check",
    SHAREPOINT_CREATE_ATTEMPT_INSERT,
    { parents: withFixtureEntity, scoped: true },
  ),
  document_review_runs_entity_workspace_fk: noRowSeed(
    "document_review_runs",
    "document_review_runs_entity_workspace_fk",
    `INSERT INTO document_review_runs (id, organization_id, workspace_id, entity_id, file_field_id, entity_version_id, content_sha256, basis, total) VALUES ('${ID}', 'org', '${WORKSPACE_ID}', '${ENTITY_ID}', '${ID_2}', '${ID_3}', repeat('b', 64), '${DOCUMENT_REVIEW_BASIS}', 1)`,
    { parents: withFixtureEntity },
  ),
  "file-object-reconciliation": {
    kind: "row-work",
    ...repairedWhen(
      "file-object-reconciliation",
      "SELECT reconcile_after IS NOT NULL AS repaired FROM organization_file_objects WHERE object_key = $1",
    ),
    seed: async (client) => {
      await client.unsafe(FIXTURE_ORGANIZATION);
      // Write rows recorded before the reconciliation columns: a write
      // identity and no schedule, under the checks the migration adds NOT
      // VALID. The fill trigger, a user trigger, pauses while they are written.
      const writeUnscheduledRows = async () => {
        await withoutFixtureGuards(
          client,
          ["organization_file_objects"],
          async () => {
            await client.unsafe(
              `INSERT INTO organization_file_objects (organization_id, object_key, size_bytes, status, write_id, reservation_started_at, updated_at) VALUES ('org', '${FILE_OBJECT_WRITER_KEY}', 0, 'reserved', 'write-1', now(), now() - interval '1 hour'), ('org', 'org/pending/repair', 0, 'reserved', 'write-2', now(), now() - interval '1 hour')`,
            );
          },
        );
      };
      await invalidateConstraint(
        client,
        "organization_file_objects",
        "organization_file_objects_reconciliation_lifecycle",
        async () => {
          await invalidateConstraint(
            client,
            "organization_file_objects",
            "organization_file_objects_reconciliation_state_domain",
            async () => {
              await invalidateConstraint(
                client,
                "organization_file_objects",
                "organization_file_objects_reconciliation_attempt_nonnegative",
                writeUnscheduledRows,
              );
            },
          );
        },
      );
    },
    writerLock: {
      column: "object_key",
      id: FILE_OBJECT_WRITER_KEY,
      table: "organization_file_objects",
    },
  },
  desktop_runner_commands_kind_check: noRowSeed(
    "desktop_runner_commands",
    "desktop_runner_commands_kind_check",
    `INSERT INTO desktop_runner_commands (run_id, kind, command_key, payload) VALUES ('${ID}', 'run.input', '${ID_2}', '{}')`,
  ),
  desktop_runner_events_request_check: noRowSeed(
    "desktop_runner_events",
    "desktop_runner_events_request_check",
    `INSERT INTO desktop_runner_events (run_id, seq, type, request_id, message) VALUES ('${ID}', 1, 'run.approval_request', '${ID_2}', '{}')`,
  ),
  chat_turns_interaction_values_check: noRowSeed(
    "chat_turns",
    "chat_turns_interaction_values_check",
    `INSERT INTO chat_turns (id, organization_id, user_id, thread_id, user_message_id, ordinal, status, assistant_message_id, interaction_type, interaction_tool_call_id) VALUES ('${ID}', 'org', 'user', '${ID_2}', '${ID_3}', 1, 'awaiting-user', '${ENTITY_ID}', 'approval', 'call')`,
  ),
  chat_queued_messages_accepted_approvals_check: noRowSeed(
    "chat_queued_messages",
    "chat_queued_messages_accepted_approvals_check",
    WAITED_QUEUED_MESSAGE,
  ),
  chat_queued_messages_computer_wait_check: noRowSeed(
    "chat_queued_messages",
    "chat_queued_messages_computer_wait_check",
    WAITED_QUEUED_MESSAGE,
  ),
  chat_limit_reminders_on_reset_check: noRowSeed(
    "chat_limit_reminders",
    "chat_limit_reminders_on_reset_check",
    `INSERT INTO chat_limit_reminders (thread_id, turn_id, organization_id, user_id, remind_at, on_reset) VALUES ('${ID}', '${ID_2}', 'org', 'user', now(), 'continue')`,
  ),
  // Written by the owner: the request role may add only its own rewrites.
  chat_message_rewrites_kept_for_check: noRowSeed(
    "chat_message_rewrites",
    "chat_message_rewrites_kept_for_check",
    `INSERT INTO chat_message_rewrites (id, rewrite_id, thread_id, message_id, fate, kind, kept_for, role, content, message_created_at) VALUES ('${ID}', '${ID_2}', '${ID_3}', '${ENTITY_ID}', 'replaced', 'edit', 'legal_hold', 'user', '{"version":3,"data":[{"type":"text","text":"Message"}]}'::jsonb, now())`,
  ),
  chat_turns_placed_approvals_check: noRowSeed(
    "chat_turns",
    "chat_turns_placed_approvals_check",
    HANDED_OVER_CHAT_TURN,
  ),
  chat_turns_status_values_check: noRowSeed(
    "chat_turns",
    "chat_turns_status_values_check",
    HANDED_OVER_CHAT_TURN,
  ),
  chat_turns_state_payload_check: noRowSeed(
    "chat_turns",
    "chat_turns_state_payload_check",
    HANDED_OVER_CHAT_TURN,
  ),
  "polarity-rule-kind": {
    kind: "row-work",
    assertPending: async (client, id) => {
      const rows = await client<{ repaired: boolean }[]>`
        SELECT kind = 'form' AND polarity = 'neutral' AS repaired
        FROM case_law_polarity_rules WHERE id = ${id}`;
      expect(rows.at(0)?.repaired, "polarity-rule-kind").toBeFalse();
    },
    assertRepaired: async (client, id) => {
      const rows = await client<{ repaired: boolean }[]>`
        SELECT kind = 'form' AND polarity = 'neutral' AS repaired
        FROM case_law_polarity_rules WHERE id = ${id}`;
      expect(rows.at(0)?.repaired, "polarity-rule-kind").toBeTrue();
    },
    // Two registered citation-form seed rules stored before kinds existed.
    seed: async (client) => {
      await exec(client, [
        `INSERT INTO case_law_polarity_rules (id, pattern, polarity, language) VALUES ('${ID_2}', 'srov\\.', 'positive', 'cs')`,
        `INSERT INTO case_law_polarity_rules (id, pattern, polarity, language) VALUES ('${ID_3}', '\\bviz\\b', 'positive', 'cs')`,
      ]);
    },
    writerLock: { id: ID_2, table: "case_law_polarity_rules" },
  },
  polarity_rules_kind_values: noRowSeed(
    "case_law_polarity_rules",
    "polarity_rules_kind_values",
    POLARITY_FORM_RULE_INSERT,
  ),
  polarity_rules_form_neutral: noRowSeed(
    "case_law_polarity_rules",
    "polarity_rules_form_neutral",
    POLARITY_FORM_RULE_INSERT,
  ),
  citations_polarity_source_values: noRowSeed(
    "case_law_citations",
    "citations_polarity_source_values",
    CLASSIFIED_CITATION_INSERT,
  ),
  citations_cited_part_values: noRowSeed(
    "case_law_citations",
    "citations_cited_part_values",
    CLASSIFIED_CITATION_INSERT,
  ),
  citations_polarity_window_bounds: noRowSeed(
    "case_law_citations",
    "citations_polarity_window_bounds",
    CLASSIFIED_CITATION_INSERT,
  ),
  citations_polarity_confidence_bounds: noRowSeed(
    "case_law_citations",
    "citations_polarity_confidence_bounds",
    CLASSIFIED_CITATION_INSERT,
  ),
  citation_reviews_text_revision_sha256: noRowSeed(
    "case_law_citation_reviews",
    "citation_reviews_text_revision_sha256",
    `INSERT INTO case_law_citation_reviews (id, citing_decision_id, citation_key, polarity, review_ref, origin, text_revision_sha256) VALUES ('${ID}', '${ID_2}', 'key', 'neutral', 'ref', 'human-review', repeat('a', 64))`,
  ),
  citation_doctrine_reviews_text_revision_sha256: noRowSeed(
    "case_law_citation_doctrine_reviews",
    "citation_doctrine_reviews_text_revision_sha256",
    `INSERT INTO case_law_citation_doctrine_reviews (id, citing_decision_id, citation_key, doctrinal_treatment, review_ref, origin, text_revision_sha256) VALUES ('${ID}', '${ID_2}', 'key', 'not_stated', 'ref', 'human-review', repeat('a', 64))`,
  ),
  "seller-settlement-accounts-backfill": {
    kind: "row-work",
    ...repairedWhen(
      "seller-settlement-accounts-backfill",
      "SELECT EXISTS (SELECT 1 FROM settlement_accounts WHERE seller_profile_id = $1) AS repaired",
    ),
    seed: async (client) => {
      await withMatter(client);
      await withFixtureAuthor(client, async (scoped) => {
        await scoped.unsafe(
          `INSERT INTO seller_profiles (id, organization_id, legal_name, default_currency, iban) VALUES ('${ID}', 'org', 'Example Law Office', 'EUR', 'DE89370400440532013000'), ('${ID_2}', 'org', 'Second Law Office', 'EUR', 'DE89370400440532013000')`,
        );
      });
    },
    writerLock: {
      id: ID,
      organizationId: "org",
      role: "stella",
      table: "seller_profiles",
    },
  },
  invoices_settlement_constraints: invoiceFkSeed(
    "invoices_settlement_account_id_settlement_accounts_id_fk",
  ),
  "issued-invoice-settlement-snapshot-backfill": {
    kind: "row-work",
    ...repairedWhen(
      "issued-invoice-settlement-snapshot-backfill",
      "SELECT settlement_snapshotted_at IS NOT NULL AS repaired FROM invoices WHERE id = $1",
    ),
    seed: async (client) => {
      await withMatter(client);
      await withFixtureAuthor(client, async (scoped) => {
        await scoped.unsafe(
          `INSERT INTO seller_profiles (id, organization_id, legal_name, default_currency, iban) VALUES ('${ID_3}', 'org', 'Example Law Office', 'EUR', 'DE89370400440532013000')`,
        );
      });
      await client.unsafe(
        `INSERT INTO invoices (id, organization_id, workspace_id, seller_profile_id, invoice_number, invoice_date, currency, status, finalized_at) VALUES ('${ID}', 'org', '${WORKSPACE_ID}', '${ID_3}', 'INV-1', '2026-09-30', 'EUR', 'finalized', '2026-09-30T10:00:00Z'), ('${ID_2}', 'org', '${WORKSPACE_ID}', '${ID_3}', 'INV-2', '2026-09-30', 'EUR', 'sent', '2026-09-30T11:00:00Z')`,
      );
    },
    writerLock: { id: ID, table: "invoices" },
  },
} as const satisfies Record<SeededRepairName, Seed>;
const seedsByName: Readonly<Record<string, Seed>> = SEEDS;

const adapter = (connection: ReservedSQL): OnlineMigrationConnection => ({
  query: async (statement, parameters = []) =>
    await connection.unsafe<unknown[]>(statement, [...parameters]),
  execute: async (statement, parameters = []) => {
    await connection.unsafe(statement, [...parameters]);
  },
  release: async () => connection.release(),
  terminate: async () => await terminateReserved(connection),
});

const quoteIdentifier = (identifier: string) =>
  `"${identifier.replaceAll('"', '""')}"`;

type ScratchClientScope = Parameters<
  Parameters<typeof withGatedTestClients>[1]
>[0];

const withScratch = async (
  name: string,
  work: (scope: ScratchClientScope) => Promise<void>,
) => {
  if (databaseUrl === undefined) {
    panic("DATABASE_URL required");
  }
  if (templateDatabase === undefined) {
    panic("STELLA_TEST_TEMPLATE_DATABASE required");
  }
  const maintenanceUrl = new URL(databaseUrl);
  maintenanceUrl.pathname = "/postgres";
  await withGatedTestClients(
    maintenanceUrl.toString(),
    async ({ openClient }) => {
      const admin = openClient().sql;
      const prefix = "online_rows_";
      const suffix = Bun.randomUUIDv7().replaceAll("-", "");
      // PostgreSQL truncates identifiers; retain the entire unique suffix.
      const labelBudget =
        POSTGRES_IDENTIFIER_MAX_BYTES - prefix.length - suffix.length - 1;
      const label = name.replaceAll(/[^a-z0-9]/gu, "_").slice(0, labelBudget);
      const database = `${prefix}${label}_${suffix}`;
      await admin.unsafe(
        `CREATE DATABASE ${quoteIdentifier(database)} TEMPLATE ${quoteIdentifier(templateDatabase)}`,
      );
      const url = new URL(databaseUrl);
      url.pathname = `/${database}`;
      try {
        await withGatedTestClients(url.toString(), work, {
          closeMode: "force",
        });
      } finally {
        await admin.unsafe(`DROP DATABASE ${quoteIdentifier(database)}`);
      }
    },
  );
};

const UNSEEDED_REPAIRS = Object.keys(unseeded.repairs);

const assertRegistryAndSeedsMatch = () => {
  // Every registered repair has a seed or is on the shrink-only unseeded
  // list (online-repairs-unseeded.test.ts), never both.
  expect(UNSEEDED_REPAIRS.filter((name) => Object.hasOwn(SEEDS, name))).toEqual(
    [],
  );
  expect([...Object.keys(SEEDS), ...UNSEEDED_REPAIRS].toSorted()).toEqual(
    ONLINE_MIGRATION_REPAIRS.map(({ name }) => name).toSorted(),
  );
};

const snapshotRows = async (client: SQL, tables: readonly string[]) => {
  const snapshot: Record<string, string[]> = {};
  for (const table of tables) {
    const rows = await client.unsafe<{ xmin: string }[]>(
      `SELECT xmin::text AS xmin FROM public."${table}" ORDER BY ctid`,
    );
    snapshot[table] = rows.map(({ xmin }) => xmin);
  }
  return snapshot;
};

type ContendingWriterOptions<T> = {
  connection: SQL;
  updates: Parameters<typeof contendSession>[0]["updates"];
  work: () => Promise<{ startMs: number; value: T }>;
};

const withContendingWriter = async <T>({
  connection,
  updates,
  work,
}: ContendingWriterOptions<T>) => {
  const events: WriterEvent[] = [];
  const abort = new AbortController();
  let committed!: () => void;
  const firstCommit = new Promise<void>((resolve) => {
    committed = resolve;
  });
  const writerRun = Result.tryPromise(
    async () =>
      await contendSession({
        connection,
        updates,
        holdMs: WRITER_HOLD_MS,
        onHeld: null,
        onEvent: (kind, at) => {
          events.push({ kind, at, session: 0 });
          if (kind === "commit") {
            committed();
          }
        },
        signal: abort.signal,
      }),
  );
  let writerOutcome!: Awaited<typeof writerRun>;
  let endMs = 0;
  const workOutcome = await Result.tryPromise(async () => {
    try {
      const ready = await Promise.race([
        firstCommit.then(() => ({ type: "commit" }) as const),
        writerRun.then((result) => ({ type: "writer", result }) as const),
      ]);
      if (ready.type === "writer") {
        if (ready.result.isErr()) {
          throw ready.result.error;
        }
        panic("Contending writer stopped before its first commit");
      }
      return await work();
    } finally {
      abort.abort();
      writerOutcome = await writerRun;
      endMs = systemClock.now();
    }
  });
  if (workOutcome.isErr() && writerOutcome.isErr()) {
    if (workOutcome.error === writerOutcome.error) {
      throw writerOutcome.error;
    }
    throw new AggregateError(
      [workOutcome.error, writerOutcome.error],
      "Repair work and contending writer both failed",
    );
  }
  if (workOutcome.isErr()) {
    throw workOutcome.error;
  }
  if (writerOutcome.isErr()) {
    throw writerOutcome.error;
  }
  return { ...workOutcome.value, endMs, events };
};

type TimedRepairOptions = {
  connection: OnlineMigrationConnection;
  repair: OnlineRepair;
  session: ReservedSQL;
  /** Told of each lost lock wait, before the repair runs again. */
  onLostWait?: () => Promise<void>;
};

/**
 * The repair as the migration runner runs it: a batch that lost its lock wait
 * behind a durable checkpoint reads pending, and the next run resumes there.
 * Any other failure, and a lost wait nothing can resume, fails at once.
 */
const runUntilSettled = async ({
  connection,
  repair,
  onLostWait,
}: Required<Omit<TimedRepairOptions, "session">>): ReturnType<
  OnlineRepair["repair"]
> => {
  const attempt = await Result.tryPromise({
    try: async () =>
      await repair.repair(
        connection,
        createUngatedTableGateForTests(connection),
      ),
    catch: (cause: unknown) => cause,
  });
  if (attempt.isOk()) {
    return attempt.value;
  }
  if (
    getPgErrorCode(attempt.error) !== PG_ERROR.LOCK_NOT_AVAILABLE ||
    (await repair.readCompletion(connection)).type !== "pending"
  ) {
    throw attempt.error;
  }
  await onLostWait();
  return await runUntilSettled({ connection, repair, onLostWait });
};

const runTimedRepair = async ({
  connection,
  repair,
  session,
  onLostWait = async () => undefined,
}: TimedRepairOptions) => {
  const result = await Result.tryPromise(
    async () =>
      await withTimeout(
        async () => await runUntilSettled({ connection, repair, onLostWait }),
        {
          timeoutMs: DEADLINE_MS,
          label: "Online repair beside a writer",
        },
      ),
  );
  if (result.isOk()) {
    return result.value;
  }
  if (rejectionCause(result.error) instanceof TimeoutError) {
    // The deadline does not cancel SQL; release its locks before draining the writer.
    const terminated = await Result.tryPromise(
      async () => await terminateReserved(session),
    );
    if (terminated.isErr()) {
      throw new AggregateError(
        [result.error, terminated.error],
        `Online repair ${repair.name} timed out and its session could not be terminated`,
      );
    }
  }
  throw result.error;
};

const exercise = async (repair: (typeof ONLINE_MIGRATION_REPAIRS)[number]) => {
  const seed = seedsByName[repair.name];
  if (seed === undefined) {
    panic(`Online repair ${repair.name} has no writer seed`);
  }
  if (seed.kind === "no-row-work") {
    await withScratch(repair.name, async ({ openClient }) => {
      const owner = openClient().sql;
      await seed.seed(owner);
      const before = await seed.snapshot(owner);
      for (const table of seed.tables) {
        expect(before[table]?.length, `${repair.name}: ${table} seed`).toBe(
          seed.rows ?? 1,
        );
      }
      const repairClient = openClient().sql;
      const repairSession = await repairClient.reserve();
      try {
        const connection = adapter(repairSession);
        expect(
          (await repair.readCompletion(connection)).type,
          repair.name,
        ).not.toBe("complete");
        const outcome = await runTimedRepair({
          connection,
          repair,
          session: repairSession,
        });
        expect(outcome.type, repair.name).toBe("complete");
        expect(
          (await repair.readCompletion(connection)).type,
          repair.name,
        ).toBe("complete");
        expect(await seed.snapshot(owner), repair.name).toEqual(before);
      } finally {
        await repairSession.release();
      }
    });
    console.log(
      JSON.stringify({
        repair: repair.name,
        maxGapMs: 0,
        commits: 0,
        refusals: 0,
      }),
    );
    return;
  }
  await withScratch(repair.name, async ({ openClient }) => {
    const owner = openClient().sql;
    await seed.seed(owner);
    await owner.unsafe(
      "CREATE TABLE repair_writer_heartbeat (id integer PRIMARY KEY, touched_at timestamptz)",
    );
    await owner.unsafe("INSERT INTO repair_writer_heartbeat (id) VALUES (1)");
    const { column = "id", organizationId, role } = seed.writerLock;
    if (role !== undefined) {
      await owner.unsafe(
        `GRANT SELECT, UPDATE ON TABLE repair_writer_heartbeat TO ${quoteIdentifier(role)}`,
      );
    }
    const writerUpdate = {
      parameters: [seed.writerLock.id],
      statement: `WITH held AS MATERIALIZED (SELECT 1 FROM public."${seed.writerLock.table}" WHERE "${column}" = $1 FOR UPDATE), changed AS (UPDATE repair_writer_heartbeat SET touched_at = clock_timestamp() WHERE id = 1 AND EXISTS (SELECT FROM held) RETURNING 1) SELECT 1 / CASE count(*) WHEN 1 THEN 1 ELSE 0 END FROM changed`,
    };
    const repairClient = openClient().sql;
    const repairSession = await repairClient.reserve();
    try {
      const connection = adapter(repairSession);
      expect(
        (await repair.readCompletion(connection)).type,
        repair.name,
      ).not.toBe("complete");
      const {
        startMs,
        endMs,
        events,
        value: outcome,
      } = await withContendingWriter({
        // Bound writer lock waits even if terminating the repair fails.
        connection: openClient({
          connection: { lock_timeout: DEADLINE_MS },
        }).sql,
        updates: [
          ...(role === undefined
            ? []
            : [`SET LOCAL ROLE ${quoteIdentifier(role)}`]),
          ...(organizationId === undefined
            ? []
            : [
                `SELECT set_config('app.organization_id', '${organizationId}', true)`,
              ]),
          writerUpdate,
        ],
        work: async () => {
          await seed.assertPending(owner, seed.writerLock.id);
          const workStartedAt = systemClock.now();
          const repaired = await runTimedRepair({
            connection,
            repair,
            session: repairSession,
          });
          return { startMs: workStartedAt, value: repaired };
        },
      });
      expect(outcome.type, repair.name).toBe("complete");
      const report = writerGapReport({
        events,
        window: { startMs, endMs },
        sessions: 1,
      });
      const verdict = judgeWriterGap(report, GAP_BUDGET_SECONDS);
      console.log(
        JSON.stringify({
          repair: repair.name,
          maxGapMs: report.maxGapMs,
          commits: report.commits,
          refusals: report.refusals,
        }),
      );
      expect(verdict.kind, `${repair.name}: ${verdict.summary}`).toBe("within");
      expect(report.refusals, repair.name).toBe(0);
      expect((await repair.readCompletion(connection)).type, repair.name).toBe(
        "complete",
      );
      await seed.assertRepaired(owner, seed.writerLock.id);
    } finally {
      await repairSession.release();
    }
  });
};

/**
 * Every registered foreign key validation, read against the migrated catalog:
 * each lifts forced row security on at most one table, the one its gate
 * watches, and one that lifts it runs here beside a writer, with rows the
 * validating session's policies would hide, rather than on the unseeded list.
 */
const assertForcedRowSecurityValidationsSeeded = async () => {
  const registered = new Set([
    ...ONLINE_MIGRATION_REPAIRS.map(({ name }) => name),
    ...ONLINE_CONSTRAINT_VALIDATIONS.map(
      ({ constraintName }) => constraintName,
    ),
  ]);
  await withScratch("forced_row_security_keys", async ({ openClient }) => {
    const session = await openClient().sql.reserve();
    try {
      const keys = await session<
        { tableName: string; constraintName: string }[]
      >`SELECT table_relation.relname AS "tableName", constraint_state.conname AS "constraintName"
        FROM pg_constraint constraint_state
        JOIN pg_class table_relation ON table_relation.oid = constraint_state.conrelid
        JOIN pg_namespace table_namespace ON table_namespace.oid = table_relation.relnamespace
        WHERE table_namespace.nspname = 'public' AND constraint_state.contype = 'f'
        ORDER BY 2`;
      const lifting: string[] = [];
      for (const key of keys.filter(({ constraintName }) =>
        registered.has(constraintName),
      )) {
        const statement = await validateConstraint(adapter(session), key);
        if (statement.lockQueue === "blocks_writers") {
          lifting.push(key.constraintName);
        }
      }
      expect(lifting).toContain("invoices_client_id_contacts_id_fk");
      expect(lifting.filter((name) => UNSEEDED_REPAIRS.includes(name))).toEqual(
        [],
      );
    } finally {
      await session.release();
    }
  });
};

/** Admits a build at once: the database and its disk report good health. */
const HEALTHY_INDEX_GATE: OnlineIndexGateOptions = {
  config: {
    health: { ...defaultConfig, busyWindows: [], longTxMaxAgeMs: 3_600_000 },
    pollMs: 1,
    retryMs: 2,
    maxSnapshotWaitMs: 600_000,
    clientConnectionCheckMs: 10,
    idleHolderMs: 3_600_000,
    longHolderMs: 3_600_000,
    parallelWorkers: 1,
    maintenanceWorkMemMb: 16,
  },
  ebs: {
    type: "reader",
    read: async () => ({
      indicator: "ebs_balance",
      kind: "normal",
      value: 100,
      threshold: 70,
      observedAt: new Date(systemClock.now()).toISOString(),
      reason: "injected healthy metric",
    }),
  },
  log: () => undefined,
};

type PlainMigrateOptions = {
  session: ReservedSQL;
  observer: ReservedSQL;
  /** Without `requiredRepairs`, the registered declarations apply. */
  online: Pick<
    NonNullable<Parameters<typeof runOnlineMigrations>[1]>,
    "repairs" | "requiredRepairs"
  >;
  sleep?: ((milliseconds: number) => Promise<void>) | undefined;
};

/** Runs migrate as a deploy does and returns how it settled. */
const runPlainMigrate = async ({
  session,
  observer,
  online,
  sleep,
}: PlainMigrateOptions): Promise<string> => {
  const reserveObserver = async () => ({
    ...adapter(observer),
    release: () => undefined,
  });
  const { status } = await runMigrationsUntilSettled({
    connection: session,
    databaseUrl: databaseUrl ?? panic("DATABASE_URL required"),
    migrationsFolder: path.resolve(import.meta.dir, "../../drizzle"),
    ebs: { type: "disabled" },
    reserveSchemaObserver: reserveObserver,
    timing: { clock: systemClock.now, emit: () => undefined },
    runOnline: async (pool, options) =>
      await runOnlineMigrations(pool, {
        ...options,
        indexGate: HEALTHY_INDEX_GATE,
        reserveObserver,
        ...online,
        log: () => undefined,
      }),
    sleep: sleep ?? (() => panic("This migrate never defers")),
  });
  return status;
};

const RECORD_INDEX =
  ONLINE_UNIQUE_INDEX_NAMES.CASE_LAW_INGESTION_FAILURES_SOURCE_RECORD_UIDX;
/** Built after `RECORD_INDEX`, and dropped with it to show what a stop skips. */
const LATER_INDEX =
  ONLINE_UNIQUE_INDEX_NAMES.CORRESPONDENCE_WS_SOURCE_ENTITY_UIDX;
const RECORD_TABLE = "case_law_ingestion_failures";

type RequiredRepairRun = {
  owner: SQL;
  /** One plain migrate, with every registered repair and the given one. */
  migrate: (options: {
    repair: OnlineRepair["repair"];
    sleep?: (milliseconds: number) => Promise<void>;
  }) => Promise<string>;
  indexes: () => Promise<{ record: string | null; later: string | null }>;
};

/** Settles the record two rows name, as a repair before its index does. */
const settleRepeatedRecord: OnlineRepair["repair"] = async (connection) => {
  await connection.execute(
    `UPDATE ${RECORD_TABLE} SET record_identity = NULL WHERE id = $1`,
    [ID_3],
  );
  return { type: "complete" };
};

/**
 * A database without the two indexes, as one that skipped the releases which
 * introduced them, holding two rows of one record.
 */
const withRepeatedRecord = async (
  name: string,
  work: (run: RequiredRepairRun) => Promise<void>,
) => {
  await withScratch(name, async ({ openClient }) => {
    const owner = openClient().sql;
    await owner.unsafe(FIXTURE_CASE_LAW_SOURCE);
    await owner.unsafe(`DROP INDEX public."${RECORD_INDEX}"`);
    await owner.unsafe(`DROP INDEX public."${LATER_INDEX}"`);
    await owner.unsafe(
      `INSERT INTO ${RECORD_TABLE} (id, source_id, case_number, error_type, error_message, record_identity) VALUES ('${ID_2}', '${ID}', '1', 'fixture', 'fixture', 'record-1'), ('${ID_3}', '${ID}', '1', 'fixture', 'fixture', 'record-1')`,
    );
    const session = await openClient().sql.reserve();
    const observer = await openClient().sql.reserve();
    try {
      await work({
        owner,
        migrate: async ({ repair, sleep }) => {
          const required: OnlineRepair = {
            name: "fixture-repeated-records",
            introducedBy: "20261003122600_fixture",
            readCompletion: async (connection) =>
              (
                await connection.query(
                  `SELECT 1 FROM ${RECORD_TABLE} WHERE record_identity IS NOT NULL GROUP BY source_id, record_identity HAVING count(*) > 1`,
                )
              ).length === 0
                ? { type: "complete" }
                : { type: "incomplete", reason: "a record has two rows" },
            repair,
          };
          return await runPlainMigrate({
            session,
            observer,
            online: {
              repairs: [...ONLINE_MIGRATION_REPAIRS, required],
              requiredRepairs: new Map([[RECORD_INDEX, required]]),
            },
            sleep,
          });
        },
        indexes: async () =>
          (
            await owner<{ record: string | null; later: string | null }[]>`
              SELECT to_regclass(${`public.${RECORD_INDEX}`})::text AS record,
                     to_regclass(${`public.${LATER_INDEX}`})::text AS later`
          ).at(0) ?? panic("Expected one row"),
      });
    } finally {
      await session.release();
      await observer.release();
    }
  });
};

describe.skipIf(!enabled)("an index that waits for a repair", () => {
  const built = { record: RECORD_INDEX, later: LATER_INDEX };
  const missing = { record: null, later: null };

  test("one plain migrate marks a repeated invoice number and builds its index; a second one changes nothing", async () => {
    await withScratch("invoice_number_migrate", async ({ openClient }) => {
      const owner = openClient().sql;
      await SEEDS["invoice-number-duplicates"].seed(owner);
      const session = await openClient().sql.reserve();
      const observer = await openClient().sql.reserve();
      try {
        const readInvoices = async () =>
          await owner.unsafe<{ id: string; stored: string }[]>(
            "SELECT id, (to_jsonb(invoices) - 'number_duplicate')::text AS stored FROM invoices ORDER BY id",
          );
        const readState = async () => ({
          marked: [
            ...(await owner.unsafe<{ id: string }[]>(
              "SELECT id FROM invoices WHERE number_duplicate",
            )),
          ],
          index: [
            ...(await owner.unsafe<{ file: number; valid: boolean }[]>(
              "SELECT c.relfilenode::int AS file, i.indisvalid AS valid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = 'invoices_seller_number_uidx'",
            )),
          ],
        });
        const migrate = async () =>
          await runPlainMigrate({
            session,
            observer,
            online: { repairs: ONLINE_MIGRATION_REPAIRS },
          });
        const invoicesBefore = await readInvoices();
        expect(await readState()).toEqual({ marked: [], index: [] });

        expect(await migrate()).toBe("applied");
        const settled = await readState();
        expect(settled).toMatchObject({
          marked: [{ id: ID }],
          index: [{ valid: true }],
        });
        expect(await readInvoices()).toEqual(invoicesBefore);

        expect(await migrate()).toBe("applied");
        expect(await readState()).toEqual(settled);
        expect(await readInvoices()).toEqual(invoicesBefore);
      } finally {
        await session.release();
        await observer.release();
      }
    });
  });

  test("one plain migrate repairs the rows and builds the index; a second one changes nothing", async () => {
    await withRepeatedRecord(
      "required_repair",
      async ({ owner, migrate, indexes }) => {
        let repairs = 0;
        const repair: OnlineRepair["repair"] = async (...args) => {
          repairs += 1;
          expect(await indexes()).toEqual(missing);
          return await settleRepeatedRecord(...args);
        };
        expect(await migrate({ repair })).toBe("applied");
        expect(await indexes()).toEqual(built);
        const readState = async () => ({
          rows: await snapshotRows(owner, [RECORD_TABLE]),
          index: await owner.unsafe<{ file: number }[]>(
            `SELECT relfilenode::int AS file FROM pg_class WHERE relname = '${RECORD_INDEX}'`,
          ),
        });
        const settled = await readState();
        expect(await migrate({ repair })).toBe("applied");
        expect(await readState()).toEqual(settled);
        expect(repairs).toBe(1);
      },
    );
  });

  test("a deferred repair stops the run at the index, and the next run resumes there", async () => {
    await withRepeatedRecord(
      "required_repair_deferred",
      async ({ migrate, indexes }) => {
        let repairs = 0;
        const sleeps: number[] = [];
        const status = await migrate({
          repair: async (...args) => {
            repairs += 1;
            return repairs === 1
              ? { type: "deferred", step: "fixture", retryAfterMs: 7 }
              : await settleRepeatedRecord(...args);
          },
          sleep: async (milliseconds) => {
            sleeps.push(milliseconds);
            expect(await indexes()).toEqual(missing);
          },
        });
        expect(status).toBe("applied");
        expect(sleeps).toEqual([7]);
        expect(repairs).toBe(2);
        expect(await indexes()).toEqual(built);
      },
    );
  });

  test("a blocked repair ends the run, names what to resolve, and builds no index after it", async () => {
    await withRepeatedRecord(
      "required_repair_blocked",
      async ({ owner, migrate, indexes }) => {
        const rows = await snapshotRows(owner, [RECORD_TABLE]);
        const stopped = await rejectionOf(
          migrate({
            repair: async () => {
              await Promise.resolve();
              throw new OnlineConstraintViolatedError({
                message: "two rows name one record; correct those rows",
                tableName: RECORD_TABLE,
                constraintName: "fixture",
                blockingKey: "Key (record_identity)=(record-1)",
                cause: undefined,
              });
            },
          }),
        );
        expect(stopped).toMatchObject({
          message: `Online index ${RECORD_INDEX} is not built: the repair fixture-repeated-records it needs is blocked on ${RECORD_TABLE}, Key (record_identity)=(record-1): two rows name one record; correct those rows. Resolve that, then run the migration again`,
        });
        expect(await indexes()).toEqual(missing);
        expect(await snapshotRows(owner, [RECORD_TABLE])).toEqual(rows);
      },
    );
  });
});

describe.skipIf(!enabled)("online repairs run beside writers", () => {
  test(
    "the seed map and the unseeded list enumerate the repair registry",
    assertRegistryAndSeedsMatch,
  );
  test(
    "a foreign key validation lifting forced row security is seeded",
    assertForcedRowSecurityValidationsSeeded,
  );
  for (const repair of ONLINE_MIGRATION_REPAIRS.filter(
    ({ name }) => !UNSEEDED_REPAIRS.includes(name),
  )) {
    test(`${repair.name} keeps its writer moving`, async () =>
      await exercise(repair));
  }

  test("the invoice number index stops at a number two issued invoices share, changes neither, and builds once the repair has marked one", async () => {
    const [index] = INVOICE_SELLER_NUMBER_UNIQUE_INDEXES;
    await withScratch("invoice_number_index", async ({ openClient }) => {
      const owner = openClient().sql;
      await SEEDS["invoice-number-duplicates"].seed(owner);
      const builder = await openClient().sql.reserve();
      const observer = await openClient().sql.reserve();
      try {
        const connection = adapter(builder);
        const build = async () =>
          await ensureOnlineIndexValid({
            connection,
            index,
            reserveObserver: async () => ({
              ...adapter(observer),
              release: () => undefined,
            }),
            gate: HEALTHY_INDEX_GATE,
          });
        const readIndex = async () =>
          (
            await owner<
              { ready: boolean; valid: boolean }[]
            >`SELECT indisready AS ready, indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass(${`public.${index.name}`})`
          ).at(0);
        const readInvoices = async () =>
          await owner.unsafe<{ id: string; stored: string }[]>(
            "SELECT id, (to_jsonb(invoices) - 'number_duplicate')::text AS stored FROM invoices ORDER BY id",
          );
        const readMarked = async () =>
          (
            await owner<
              { id: string }[]
            >`SELECT id FROM invoices WHERE number_duplicate`
          ).map(({ id }) => id);

        const invoicesBefore = await readInvoices();
        expect(getPgErrorCode(await rejectionOf(build()))).toBe(
          PG_ERROR.UNIQUE_VIOLATION,
        );
        // Not ready: PostgreSQL does not apply it to later changes of the two.
        expect(await readIndex()).toEqual({ ready: false, valid: false });
        expect(await readInvoices()).toEqual(invoicesBefore);
        expect(await readMarked()).toEqual([]);

        expect(
          await INVOICE_NUMBER_DUPLICATE_REPAIR.repair(connection),
        ).toEqual({
          type: "complete",
        });
        expect(await build()).toEqual({ type: "complete" });
        expect(await readIndex()).toEqual({ ready: true, valid: true });
        expect(await readInvoices()).toEqual(invoicesBefore);
        expect(await readMarked()).toEqual([ID]);

        const issuedAgain = await rejectionOf(
          owner.unsafe(
            `INSERT INTO invoices (id, organization_id, workspace_id, seller_profile_id, invoice_number, invoice_date, currency, status, finalized_at) VALUES ('${CONTACT_ID}', 'org', '${WORKSPACE_ID}', '${ID_3}', 'Inv-1', '2026-09-30', 'EUR', 'finalized', '2026-09-30T12:00:00Z')`,
          ),
        );
        expect(
          isPgConstraintError(
            issuedAgain,
            PG_ERROR.UNIQUE_VIOLATION,
            index.name,
          ),
        ).toBe(true);
      } finally {
        await builder.release();
        await observer.release();
      }
    });
  });

  test("a number repeated during the first scan of its index stops the build in the second, and the repair lets it be rebuilt", async () => {
    const [index] = INVOICE_SELLER_NUMBER_UNIQUE_INDEXES;
    await withScratch("invoice_number_index_scan", async ({ openClient }) => {
      const owner = openClient().sql;
      await SEEDS["invoice-number-duplicates"].seed(owner);
      await owner`DELETE FROM invoices WHERE id = ${ID}`;
      const builder = await openClient().sql.reserve();
      const earlier = await openClient().sql.reserve();
      const issuer = await openClient().sql.reserve();
      const pidOf = async (session: typeof builder) =>
        (await session<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`).at(0)
          ?.pid ?? panic("Expected a session's pid");
      const waitingPid = await pidOf(builder);
      const readIndex = async () =>
        (
          await owner<
            { ready: boolean; valid: boolean }[]
          >`SELECT indisready AS ready, indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass(${`public.${index.name}`})`
        ).at(0);
      try {
        // The build waits for this writer before its first scan. The repeat is
        // written meanwhile and committed only once that scan has passed it.
        await earlier.unsafe("BEGIN");
        await earlier.unsafe("LOCK TABLE invoices IN ROW EXCLUSIVE MODE");
        const refused = rejectionOf(builder.unsafe(index.createSql));
        await waitForBlockedPid(owner, {
          waitingPid,
          holdingPid: await pidOf(earlier),
        });
        await issuer.unsafe("BEGIN");
        await issuer.unsafe(
          `INSERT INTO invoices (id, organization_id, workspace_id, seller_profile_id, invoice_number, invoice_date, currency, status, finalized_at) VALUES ('${ID}', 'org', '${WORKSPACE_ID}', '${ID_3}', 'inv-1', '2026-09-30', 'EUR', 'finalized', '2026-09-30T11:00:00Z')`,
        );
        await earlier.unsafe("COMMIT");
        await waitForBlockedPid(owner, {
          waitingPid,
          holdingPid: await pidOf(issuer),
        });
        await issuer.unsafe("COMMIT");
        expect(getPgErrorCode(await refused)).toBe(PG_ERROR.UNIQUE_VIOLATION);
        expect(await readIndex()).toEqual({ ready: true, valid: false });
        // PostgreSQL applies a ready index to writes, valid or not.
        expect(
          getPgErrorCode(
            await rejectionOf(
              owner`UPDATE invoices SET invoice_number = 'Inv-1' WHERE id = ${ID}`,
            ),
          ),
        ).toBe(PG_ERROR.UNIQUE_VIOLATION);

        const connection = adapter(builder);
        expect(
          await INVOICE_NUMBER_DUPLICATE_REPAIR.repair(connection),
        ).toEqual({
          type: "complete",
        });
        expect(
          await ensureOnlineIndexValid({
            connection,
            index,
            reserveObserver: async () => ({
              ...adapter(earlier),
              release: () => undefined,
            }),
            gate: HEALTHY_INDEX_GATE,
          }),
        ).toEqual({ type: "complete" });
        expect(await readIndex()).toEqual({ ready: true, valid: true });
        const marked = await owner<
          { id: string }[]
        >`SELECT id FROM invoices WHERE number_duplicate`;
        expect(marked.map(({ id }) => id)).toEqual([ID]);
      } finally {
        await builder.release();
        await earlier.release();
        await issuer.release();
      }
    });
  });

  test("the library usage key installation locks in a count writer's order and never deadlocks with it", async () => {
    const [repair] = LIBRARY_USAGE_ORGANIZATION_KEY_REPAIRS;
    if (repair === undefined) {
      throw new TypeError("The skill reference repair is registered");
    }
    await withScratch("library_key_lock_order", async ({ openClient }) => {
      const owner = openClient().sql;
      await SEEDS.library_usage_items_skill_fk.seed(owner);
      const writer = await openClient().sql.reserve();
      const laterWriter = await openClient().sql.reserve();
      const repairSession = await openClient().sql.reserve();
      const pidOf = async (session: typeof writer) =>
        (await session<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`).at(0)
          ?.pid ?? 0;
      const waiting = async (pid: number) =>
        (
          await owner<
            { waiting: boolean }[]
          >`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid = ${pid} AND NOT granted) AS waiting`
        ).at(0)?.waiting === true;
      try {
        const repairPid = await pidOf(repairSession);
        const laterWriterPid = await pidOf(laterWriter);
        // The use's writer in record.ts: one INSERT ... SELECT that locks the
        // counts, its target, before the skill it reads.
        await writer`BEGIN`;
        await writer`SET LOCAL lock_timeout = '2s'`;
        expect(await writer.unsafe(COUNT_SKILL_USE)).toEqual([{ item_id: ID }]);
        const connection = adapter(repairSession);
        const installing = Result.tryPromise({
          try: async () =>
            await repair.repair(
              connection,
              // One long lock request, so the wait is observable.
              createUngatedTableGateForTests(connection, {
                config: {
                  lockTimeoutsMs: [DEADLINE_MS],
                  pauseBaseMs: 1,
                  pauseCapMs: 1,
                  // The ladder starts no request its budget cannot hold.
                  budgetMs: 2 * DEADLINE_MS,
                },
                runtime: DEFAULT_LOCK_RETRY_RUNTIME,
              }),
            ),
          catch: (cause: unknown) => cause,
        });
        await waitForExternalState({
          description: "the installation waits for a table lock",
          intervalMs: 5,
          read: async () => await waiting(repairPid),
        });
        // It waits on the counts, as the writer locked them first, and holds
        // nothing on the skills.
        const locks = await owner<
          { relation: string; mode: string; granted: boolean }[]
        >`SELECT c.relname AS relation, l.mode, l.granted FROM pg_locks l JOIN pg_class c ON c.oid = l.relation WHERE l.pid = ${repairPid} AND c.relname IN ('agent_skills', 'library_usage_items') ORDER BY c.relname, l.mode`;
        expect([...locks]).toEqual([
          {
            relation: "library_usage_items",
            mode: "AccessExclusiveLock",
            granted: false,
          },
        ]);
        // A later use queues behind the installation on the counts before it
        // takes anything on the skills. Taken parent first, the installation
        // would wait here for this writer's counts while it waits for the
        // skills: a deadlock.
        const laterUse = Result.tryPromise({
          try: async () => {
            await laterWriter`SET lock_timeout = '10s'`;
            return await laterWriter.unsafe<{ item_id: string }[]>(
              COUNT_SKILL_USE,
            );
          },
          catch: (cause: unknown) => cause,
        });
        await waitForExternalState({
          description: "the later use queues behind the installation",
          intervalMs: 5,
          read: async () => await waiting(laterWriterPid),
        });
        // The writer's next use in its transaction holds what it needs.
        expect(await writer.unsafe(COUNT_SKILL_USE)).toEqual([{ item_id: ID }]);
        await writer`COMMIT`;
        const installed = await installing;
        expect(installed.isOk() && installed.value).toEqual({
          type: "complete",
        });
        const later = await laterUse;
        expect(later.isOk() && [...later.value]).toEqual([{ item_id: ID }]);
        expect((await repair.readCompletion(connection)).type).toBe("complete");
      } finally {
        await writer`ROLLBACK`;
        await writer.release();
        await laterWriter.release();
        await repairSession.release();
      }
    });
  });

  test("a repair that loses its lock wait resumes from its checkpoint", async () => {
    const repair =
      createLibraryUsageAllTimeCarry({ batchSize: 1 }).find(
        ({ name }) => name === "library-usage-all-time-template-counters",
      ) ?? panic("The template counter carry is registered");
    const ids = [ID, ID_2, ID_3].toSorted();
    const heldId = ids[2] ?? panic("Three templates are seeded");
    await withScratch("lost_wait_resumes", async ({ openClient }) => {
      const owner = openClient().sql;
      await exec(owner, [
        FIXTURE_ORGANIZATION,
        FIXTURE_USER,
        ...ids.map(
          (id) =>
            `INSERT INTO templates (id, organization_id, name, file_name, s3_key, size_bytes, created_by, use_count) VALUES ('${id}', 'org', 'Template', 'template.docx', 'org/templates/${id}.docx', 1, 'user', 3)`,
        ),
      ]);
      const readRows = async () =>
        await owner.unsafe<{ id: string; version: string; uses: number }[]>(
          "SELECT template.id::text AS id, template.xmin::text AS version, item.all_time_uses::int AS uses FROM templates AS template JOIN library_usage_items AS item ON item.item_id = template.id WHERE template.use_count = 0 ORDER BY template.id",
        );
      const writer = await openClient().sql.reserve();
      const repairSession = await openClient().sql.reserve();
      try {
        const connection = adapter(repairSession);
        /** The id each page read after, in the order the pages were read. */
        const readAfter: unknown[] = [];
        const lost: {
          pagesRead: number;
          rows: Awaited<ReturnType<typeof readRows>>;
        }[] = [];
        await writer`BEGIN`;
        await writer`SELECT id FROM templates WHERE id = ${heldId} FOR UPDATE`;

        const outcome = await runTimedRepair({
          connection: {
            ...connection,
            query: async (statement, parameters = []) => {
              if (statement.includes("ORDER BY templates.id")) {
                readAfter.push(parameters[1] ?? null);
              }
              return await connection.query(statement, parameters);
            },
          },
          repair,
          session: repairSession,
          onLostWait: async () => {
            lost.push({ pagesRead: readAfter.length, rows: await readRows() });
            await writer`ROLLBACK`;
          },
        });

        expect(outcome.type).toBe("complete");
        const [stop] = lost;
        if (lost.length !== 1 || stop === undefined) {
          panic("The repair is expected to lose exactly one lock wait");
        }
        expect(stop.rows.map(({ id }) => id)).toEqual(ids.slice(0, 2));
        // Resumed behind the second template, not from the first again.
        expect(readAfter.slice(0, stop.pagesRead)).toEqual([
          null,
          ids[0],
          ids[1],
        ]);
        expect(readAfter.at(stop.pagesRead)).toBe(ids[1]);
        const rows = await readRows();
        expect(rows.map(({ id, uses }) => ({ id, uses }))).toEqual(
          ids.map((id) => ({ id, uses: 3 })),
        );
        expect(rows.slice(0, 2)).toEqual([...stop.rows]);
        expect((await repair.readCompletion(connection)).type).toBe("complete");
      } finally {
        await writer`ROLLBACK`;
        await writer.release();
        await repairSession.release();
      }
    });
  });

  test("the writer-gap judge rejects a repair holding its row for 2.5 s", async () => {
    await withScratch("self_test", async ({ openClient }) => {
      const owner = openClient().sql;
      await owner.unsafe(
        "CREATE TABLE fixture_repair (id integer PRIMARY KEY, touched_at timestamptz)",
      );
      await owner.unsafe("INSERT INTO fixture_repair (id) VALUES (1)");
      const repairClient = openClient().sql;
      const repair = await repairClient.reserve();
      try {
        const { startMs, endMs, events } = await withContendingWriter({
          // Bound writer lock waits even if terminating the repair fails.
          connection: openClient({
            connection: { lock_timeout: DEADLINE_MS },
          }).sql,
          updates: [
            "WITH changed AS (UPDATE fixture_repair SET touched_at = clock_timestamp() WHERE id = 1 RETURNING 1) SELECT 1 / CASE count(*) WHEN 1 THEN 1 ELSE 0 END FROM changed",
          ],
          work: async () => {
            const holdStartedAt = systemClock.now();
            await repair.begin(async (tx) => {
              await tx.unsafe(
                "UPDATE fixture_repair SET touched_at = clock_timestamp() WHERE id = 1",
              );
              // real-time: Deliberately hold the PostgreSQL row beyond the 2 s writer-gap budget so the negative oracle must fail.
              await systemClock.sleep(2500);
            });
            return { startMs: holdStartedAt, value: undefined };
          },
        });
        const report = writerGapReport({
          events,
          window: { startMs, endMs },
          sessions: 1,
        });
        expect(judgeWriterGap(report, GAP_BUDGET_SECONDS).kind).toBe("over");
      } finally {
        await repair.release();
      }
    });
  });
});
