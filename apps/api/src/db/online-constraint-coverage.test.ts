import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";

import { entityFeatureGateMetadata } from "./entity-feature-gate-metadata";
import { ENTITY_FEATURE_GATE_CONSTRAINT_NAMES } from "./entity-feature-gate-repair";
import { ONLINE_CONSTRAINT_VALIDATIONS } from "./online-migrations";
import * as schema from "./schema";
import { schemaTables } from "./schema-tables";

const DRIZZLE = new URL("../../drizzle/", import.meta.url);

const NOT_VALID = /\bNOT\s+VALID\b/iu;
const DOLLAR_TAG = /^\$(?:[A-Z_a-z]\w*)?\$/u;
const DO_BLOCK = /^\s*DO(?:\s+LANGUAGE\s+\w+)?\s*$/iu;

type Scanned = {
  /** The statements that run, with comments and literals blanked out. */
  statements: string[];
  /** Literals and bodies that hold NOT VALID: SQL this scan cannot read. */
  opaque: string[];
};

/** The index of the quote that closes the literal opened at `start`. */
const literalEnd = (sql: string, start: number, backslash: boolean) => {
  let index = start + 1;
  while (index < sql.length) {
    if (backslash && sql[index] === "\\") {
      index += 2;
    } else if (sql[index] === "'" && sql[index + 1] === "'") {
      index += 2;
    } else if (sql[index] === "'") {
      return index;
    } else {
      index += 1;
    }
  }
  return sql.length;
};

/** The index after the comment opened at `start`; block comments nest. */
const commentEnd = (sql: string, start: number) => {
  if (sql.startsWith("--", start)) {
    const end = sql.indexOf("\n", start);
    return end === -1 ? sql.length : end;
  }
  let depth = 0;
  let index = start;
  while (index < sql.length) {
    if (sql.startsWith("/*", index)) {
      depth += 1;
      index += 2;
    } else if (sql.startsWith("*/", index)) {
      depth -= 1;
      index += 2;
      if (depth === 0) {
        return index;
      }
    } else {
      index += 1;
    }
  }
  return sql.length;
};

/**
 * Splits SQL into the statements it runs. Comments, string literals and
 * quoted identifiers cannot name or end a statement. A DO block's body runs,
 * so its statements count; any other dollar-quoted body (a function, a
 * literal) runs later or never, so it is read as opaque.
 */
const scan = (sql: string): Scanned => {
  const statements: string[] = [];
  const opaque: string[] = [];
  let current = "";
  let index = 0;
  while (index < sql.length) {
    const char = sql[index];
    if (sql.startsWith("--", index) || sql.startsWith("/*", index)) {
      index = commentEnd(sql, index);
      current += " ";
    } else if (char === "'") {
      const end = literalEnd(sql, index, /(?:^|\W)E$/iu.test(current));
      const literal = sql.slice(index, end + 1);
      if (NOT_VALID.test(literal)) {
        opaque.push(literal);
      }
      index = end + 1;
      current += "''";
    } else if (char === '"') {
      let end = sql.indexOf('"', index + 1);
      while (end !== -1 && sql[end + 1] === '"') {
        end = sql.indexOf('"', end + 2);
      }
      const close = end === -1 ? sql.length : end + 1;
      current += sql.slice(index, close);
      index = close;
    } else if (char === "$" && !/[\w$]$/u.test(current)) {
      const tag = DOLLAR_TAG.exec(sql.slice(index, index + 64))?.[0];
      if (tag === undefined) {
        current += char;
        index += 1;
        continue;
      }
      const start = index + tag.length;
      const close = sql.indexOf(tag, start);
      const body = sql.slice(start, close === -1 ? sql.length : close);
      if (DO_BLOCK.test(current)) {
        const inner = scan(body);
        statements.push(...inner.statements);
        opaque.push(...inner.opaque);
      } else if (NOT_VALID.test(body)) {
        opaque.push(body.trim());
      }
      index = close === -1 ? sql.length : close + tag.length;
      current += " ";
    } else if (char === ";") {
      statements.push(current);
      current = "";
      index += 1;
    } else {
      current += char;
      index += 1;
    }
  }
  statements.push(current);
  return { statements, opaque };
};

/** Splits on the commas outside parentheses. */
const clausesOf = (text: string): string[] => {
  const clauses: string[] = [];
  let depth = 0;
  let start = 0;
  // UTF-16 indexes, the ones `slice` takes.
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth -= 1;
    } else if (char === "," && depth === 0) {
      clauses.push(text.slice(start, index));
      start = index + 1;
    }
  }
  clauses.push(text.slice(start));
  return clauses;
};

const TABLE = String.raw`(?:"?public"?\s*\.\s*)?"?(\w+)"?`;
const IDENTIFIER = String.raw`(?:"([^"]+)"|(\w+))`;
const ALTER_TABLE = new RegExp(
  String.raw`\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${TABLE}(?=\s)([\s\S]*)$`,
  "iu",
);
const DROP_TABLE = /\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([\s\S]*)$/iu;
const DROPPED_TABLE = new RegExp(String.raw`^\s*${TABLE}`, "iu");
const CONSTRAINT_CLAUSE = new RegExp(
  String.raw`^\s*(ADD|DROP|VALIDATE)\s+CONSTRAINT\s+(?:IF\s+EXISTS\s+)?${IDENTIFIER}([\s\S]*)$`,
  "iu",
);
const RENAME_CONSTRAINT = new RegExp(
  String.raw`^\s*RENAME\s+CONSTRAINT\s+${IDENTIFIER}\s+TO\s+${IDENTIFIER}`,
  "iu",
);
const RENAME_TABLE = /^\s*RENAME\s+TO\s+"?(\w+)"?/iu;

type Migration = { name: string; sql: string };

type Replay = {
  /** `table.constraint` keys left NOT VALID, with the migration that did. */
  owed: Map<string, string>;
  /** NOT VALID constraints the replay cannot attribute to a name. */
  unreadable: string[];
};

/**
 * Which constraints the migrations leave NOT VALID, replayed in order: a NOT
 * VALID add owes a validation, and a valid add, a drop, a VALIDATE or a drop
 * of its table settles it.
 */
const replay = (migrations: readonly Migration[]): Replay => {
  const owed = new Map<string, string>();
  const unreadable: string[] = [];
  const forgetTable = (table: string) => {
    for (const key of [...owed.keys()]) {
      if (key.startsWith(`${table}.`)) {
        owed.delete(key);
      }
    }
  };
  for (const migration of migrations) {
    const { statements, opaque } = scan(migration.sql);
    unreadable.push(...opaque.map((text) => `${migration.name}: ${text}`));
    for (const statement of statements) {
      const altered = ALTER_TABLE.exec(statement);
      if (altered === null) {
        const dropped = DROP_TABLE.exec(statement);
        if (dropped !== null) {
          for (const name of clausesOf(dropped[1] ?? "")) {
            const table = DROPPED_TABLE.exec(name)?.[1];
            if (table !== undefined) {
              forgetTable(table);
            }
          }
        } else if (NOT_VALID.test(statement)) {
          unreadable.push(`${migration.name}: ${statement.trim()}`);
        }
        continue;
      }
      const [, table = "", body = ""] = altered;
      for (const clause of clausesOf(body)) {
        const constraint = CONSTRAINT_CLAUSE.exec(clause);
        if (constraint !== null) {
          const [, verb = "", quoted, bare, rest = ""] = constraint;
          const key = `${table}.${quoted ?? bare ?? ""}`;
          if (verb.toUpperCase() === "ADD" && NOT_VALID.test(rest)) {
            owed.set(key, migration.name);
          } else {
            owed.delete(key);
          }
          continue;
        }
        const renamed = RENAME_CONSTRAINT.exec(clause);
        if (renamed !== null) {
          const [, fromQuoted, fromBare, toQuoted, toBare] = renamed;
          const from = `${table}.${fromQuoted ?? fromBare ?? ""}`;
          const source = owed.get(from);
          owed.delete(from);
          if (source !== undefined) {
            owed.set(`${table}.${toQuoted ?? toBare ?? ""}`, source);
          }
          continue;
        }
        const movedTo = RENAME_TABLE.exec(clause)?.[1];
        if (movedTo !== undefined) {
          for (const [key, source] of [...owed]) {
            if (key.startsWith(`${table}.`)) {
              owed.delete(key);
              owed.set(`${movedTo}.${key.slice(table.length + 1)}`, source);
            }
          }
          continue;
        }
        if (NOT_VALID.test(clause)) {
          unreadable.push(`${migration.name}: ${clause.trim()}`);
        }
      }
    }
  }
  return { owed, unreadable };
};

const readMigrations = (): Migration[] =>
  readdirSync(DRIZZLE, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map(({ name }) => name)
    .toSorted()
    .map((name) => ({
      name,
      sql: readFileSync(new URL(`${name}/migration.sql`, DRIZZLE), "utf-8"),
    }));

/**
 * NOT VALID constraints that migrations before this check left without an
 * online validation. Shrink-only: give one an online validation (or validate
 * it in a migration) and remove it here.
 */
const UNOWNED_BEFORE_THIS_CHECK: ReadonlySet<string> = new Set([
  "audit_logs.audit_logs_activity_category_check",
  "audit_logs.audit_logs_approval_status_check",
  "audit_logs.audit_logs_performer_type_check",
  "audit_logs.audit_logs_trigger_type_check",
  "bilingual_translation_rows.bilingual_translation_rows_table_layout_values_check",
  "case_law_citation_resolution_census.case_law_citation_resolution_census_bucket_values",
  "case_law_citations.citations_cited_court_country_values",
  "case_law_citations.citations_cited_decision_type_hint_values",
  "case_law_citations.citations_cited_sheet_number_shape",
  "case_law_citations.citations_identifier_type_values",
  "case_law_citations.citations_resolution_rule_id_values",
  "case_law_decision_identifiers.case_law_decision_identifiers_independent_claims",
  "case_law_decision_identifiers.case_law_decision_identifiers_type_values",
  "case_law_decisions.case_law_decisions_case_number_type_values",
  "case_law_decisions.case_law_decisions_corpus_mirror_status_values",
  "case_law_decisions.case_law_decisions_court_id_by_country",
  "case_law_decisions.case_law_decisions_parsed_input_state_check",
  "case_law_decisions.case_law_decisions_pending_corpus_mirror_has_no_pointers",
  "case_law_decisions.case_law_decisions_projection_epoch_nonnegative",
  "case_law_decisions.case_law_decisions_redacted_payload_erased",
  "case_law_held_decision_attachments.case_law_held_decision_attachments_basis_values",
  "case_law_held_decision_attachments.case_law_held_decision_attachments_document_shape",
  "case_law_held_decision_attachments.case_law_held_decision_attachments_review_shape",
  "case_law_index_jobs.case_law_index_jobs_operation_values",
  "case_law_index_jobs.case_law_index_jobs_succeeded_error_message",
  "case_law_ingestion_events.case_law_ingestion_events_status_valid",
  "case_law_ingestion_failure_evidence.case_law_failure_evidence_retry_values_check",
  "case_law_provision_citations.provision_citations_applied_version_shape",
  "case_law_provision_citations.provision_citations_eu_work_identity",
  "case_law_provision_citations.provision_citations_misprint_correction_shape",
  "case_law_provision_citations.provision_citations_name_segment_shape",
  "case_law_provision_citations.provision_citations_print_segment_shape",
  "case_law_provision_citations.provision_citations_selection_values",
  "case_law_provision_citations.provision_citations_span_role_values",
  "case_law_provision_citations.provision_citations_target_status_values",
  "case_law_provision_citations.provision_citations_work_number_shape",
  "case_law_sources.case_law_sources_checkpoint_observation_order_monotonic",
  "chat_local_run_step_contents.chat_local_run_step_contents_awaited_check",
  "chat_local_run_step_contents.chat_local_run_step_contents_message_fk",
  "chat_local_run_step_contents.chat_local_run_step_contents_outcome_check",
  "chat_local_run_step_contents.chat_local_run_step_contents_owner_check",
  "chat_messages.chat_messages_revision_nonnegative",
  "chat_run_log_entries.chat_run_log_entries_text_end_check",
  "chat_run_logs.chat_run_logs_reference_summary_size_check",
  "chat_thread_shares.chat_thread_shares_role_check",
  "chat_threads.chat_threads_chat_cloud_approvals_check",
  "chat_threads.chat_threads_generation_provenance_valid",
  "contacts.contacts_date_of_birth_check",
  "contacts.contacts_nationality_codes_check",
  "contacts.contacts_person_details_check",
  "desktop_runner_runs.desktop_runner_runs_harness_boundary_check",
  "desktop_runner_runs.desktop_runner_runs_harness_session_lost_check",
  "entities.entities_list_item_type_task_only",
  "extracted_content.extracted_content_ocr_payload_complete_check",
  "extracted_content.extracted_content_source_entity_version_id_entity_versions_id_f",
  "extracted_content.extracted_content_source_field_id_fields_id_fk",
  "extracted_content.extracted_content_source_sha256_hex_check",
  "flow_run_steps.flow_run_steps_review_task_entity_id_entities_id_fk",
  "folio_collab_room_tokens.folio_collab_room_tokens_source_session_id_session_id_fk",
  "hosted_checkout_claims.hosted_checkout_claims_url_has_session_check",
  "invoice_lines.invoice_lines_billing_purpose_check",
  "invoices.invoices_billing_mode_check",
  "legal_list_claim_review_events.legal_list_claim_review_events_carried_from_check",
  "legal_list_claim_review_events.legal_list_claim_review_events_kind_check",
  "legal_list_claim_review_events.legal_list_claim_review_events_reason_check",
  "legislation_amendments.legislation_amendments_effect_projection",
  "legislation_documents.legislation_documents_projection_epoch_nonnegative",
  "legislation_index_jobs.legislation_index_jobs_operation_values",
  "legislation_index_jobs.legislation_index_jobs_succeeded_error_message",
  "organization.organization_monitoring_slug_check",
  "organization_sso_policy.organization_sso_policy_provisioning_mode_check",
  "organization_sso_policy.organization_sso_policy_seat_limit_check",
  "playbook_definitions.playbook_definitions_approved_by_fk",
  "rate_entries.rate_entries_exclusive_target_check",
  "rate_entries.rate_entries_role_check",
  "report_exports.report_exports_result_field_fk",
  "scheduler_jobs.scheduler_jobs_parking_check",
  "scheduler_jobs.scheduler_jobs_pause_attribution_check",
  "scheduler_jobs.scheduler_jobs_pause_audit_unpausable_check",
  "scheduler_jobs.scheduler_jobs_pause_finite_check",
  "session.session_monitoring_principal_check",
  "sharepoint_connections.sharepoint_connections_state_fields_check",
  "signals.signals_kind_check",
  "signals.signals_kind_origin_check",
  "sso_provider.sso_provider_single_protocol_check",
  "style_sets.style_sets_scan_state_check",
  "template_versions.template_versions_scan_state_check",
  "templates.templates_scan_state_check",
  "time_entries.time_entries_activity_group_check",
  "time_entries.time_entries_approval_provenance_check",
  "time_entries.time_entries_approver_user_id_user_id_fk",
  "time_entries.time_entries_client_workspace_check",
  "time_entries.time_entries_invoice_attachment_check",
  "time_entries.time_entries_return_metadata_check",
  "usage_events.usage_events_action_identity_pair",
  "work_obligations.work_obligations_source_type_check",
]);

// timeout: deriving the gate graph from the whole schema and reading every migration is synchronous work of a few seconds on a cold runner.
test("every NOT VALID constraint the migrations leave is validated by an online step", () => {
  const owned = new Set(
    ONLINE_CONSTRAINT_VALIDATIONS.map(
      ({ tableName, constraintName }) => `${tableName}.${constraintName}`,
    ),
  );
  // The entity feature gate repair validates its checks on every relation of
  // the gate graph, and reads as incomplete while one is NOT VALID.
  for (const { tableName } of entityFeatureGateMetadata(schemaTables(schema))) {
    for (const constraintName of ENTITY_FEATURE_GATE_CONSTRAINT_NAMES) {
      owned.add(`${tableName}.${constraintName}`);
    }
  }
  const { owed, unreadable } = replay(readMigrations());
  // A constraint this replay cannot name cannot be checked: name it, and add
  // it in SQL that runs as written.
  expect(unreadable).toEqual([]);
  const unowned = [...owed.keys()].filter((key) => !owned.has(key)).toSorted();
  expect(unowned.filter((key) => !UNOWNED_BEFORE_THIS_CHECK.has(key))).toEqual(
    [],
  );
  expect(
    [...UNOWNED_BEFORE_THIS_CHECK].filter((key) => !unowned.includes(key)),
  ).toEqual([]);
}, 30_000);

const owedAfter = (...sql: string[]) => {
  const { owed, unreadable } = replay(
    sql.map((text, index) => ({ name: `m${index}`, sql: text })),
  );
  return { owed: [...owed.keys()].toSorted(), unreadable };
};

test("the replay reads each shape a migration adds a constraint in", () => {
  expect(
    owedAfter(`ALTER TABLE IF EXISTS ONLY "public"."a"
      ADD CONSTRAINT "a_sep" CHECK (sep IN (',', ';')) NOT
        VALID, -- VALIDATE CONSTRAINT a_sep;
      ADD CONSTRAINT b_ok CHECK (x > 0);
    /* outer /* VALIDATE CONSTRAINT a_sep; */ ALTER TABLE a VALIDATE CONSTRAINT a_sep; */
    ALTER TABLE a ADD CONSTRAINT a_e CHECK (y <> E'\\';') NOT VALID;
    DO $outer$ BEGIN
      ALTER TABLE "a" ADD CONSTRAINT "a do" CHECK (z) NOT VALID;
    END $outer$;`),
  ).toEqual({ owed: ["a.a do", "a.a_e", "a.a_sep"], unreadable: [] });
});

test("the replay settles a constraint only by SQL that runs", () => {
  const added = "ALTER TABLE a ADD CONSTRAINT c CHECK (x) NOT VALID;";
  expect(owedAfter(added, "ALTER TABLE a VALIDATE CONSTRAINT c;").owed).toEqual(
    [],
  );
  expect(owedAfter(added, "DROP TABLE IF EXISTS b, a CASCADE;").owed).toEqual(
    [],
  );
  expect(
    owedAfter(added, 'ALTER TABLE a RENAME CONSTRAINT c TO "d";').owed,
  ).toEqual(["a.d"]);
  expect(owedAfter(added, "ALTER TABLE a RENAME TO b;").owed).toEqual(["b.c"]);
  // A function body runs later, or never; a literal never runs.
  expect(
    owedAfter(
      added,
      `CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $fn$
        BEGIN ALTER TABLE a VALIDATE CONSTRAINT c; END $fn$;
      COMMENT ON TABLE a IS $$ALTER TABLE a VALIDATE CONSTRAINT c;$$;
      SELECT 'it''s; ALTER TABLE a VALIDATE CONSTRAINT c;';`,
    ).owed,
  ).toEqual(["a.c"]);
});

test("the replay reports a NOT VALID constraint it cannot name", () => {
  const { unreadable } = owedAfter(
    "ALTER TABLE a ADD CHECK (x > 0) NOT VALID;",
    "ALTER TABLE other.a ADD CONSTRAINT c CHECK (x > 0) NOT VALID;",
    `DO $$ BEGIN
      EXECUTE format($q$ALTER TABLE %I ADD CONSTRAINT c CHECK (x) NOT VALID$q$, 'a');
    END $$;`,
    "SELECT 'ALTER TABLE a ADD CONSTRAINT c CHECK (x) NOT VALID';",
  );
  expect(unreadable.map((entry) => entry.slice(0, 2))).toEqual([
    "m0",
    "m1",
    "m2",
    "m3",
  ]);
});
