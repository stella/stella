/**
 * Every trigger the migrations leave in place is installed in the test
 * database, so a writer that breaks one fails its tests instead of production.
 *
 * Schema push has no construct for triggers, so each one reaches the test
 * database only through an installer in `pglite-schema.ts`. The allowlist
 * names the triggers not installed yet and only shrinks: an entry that is
 * installed, that the migrations no longer define, or that a migration after
 * the allowlist closed created, fails the test.
 */

import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import nodePath from "node:path";

import { CORPUS_PROJECTION_SEEDING_GUARD_TRIGGER } from "@/api/tests/helpers/corpus-projection-seeding-guard";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const DRIZZLE_DIR = nodePath.resolve(import.meta.dir, "../../drizzle");

/** `table.trigger`, sorted. */
const TRIGGERS_NOT_INSTALLED_IN_TESTS = [
  "case_law_decisions.case_law_corpus_jurisdictions_country_update",
  "case_law_decisions.case_law_corpus_jurisdictions_insert",
  "case_law_decisions.case_law_decisions_legacy_corpus_mirror_settle",
  "case_law_decisions.case_law_decisions_legacy_redaction_fence",
  "case_law_decisions.case_law_decisions_projection_epoch_monotonic",
  "case_law_index_jobs.case_law_index_jobs_legacy_redaction_tombstone",
  "case_law_search_documents.case_law_search_documents_clear_preview_generation",
  "case_law_search_documents.case_law_search_documents_redaction_fence",
  "case_law_sources.case_law_sources_descriptor_shape",
  "case_law_sources.case_law_sources_legacy_checkpoint_fence",
  "chat_thread_compactions.chat_thread_compactions_address_and_queue_memory",
  "chat_thread_search_documents.chat_search_documents_clear_preview_generation",
  "contact_search_documents.contact_search_documents_clear_preview_generation",
  "corpus_index_generations.corpus_index_generations_identity_immutable",
  "corpus_index_generations.corpus_index_generations_retired_terminal",
  "corpus_index_projection_intents.corpus_index_projection_intents_delete_guard",
  "corpus_index_projection_intents.corpus_index_projection_intents_expected_document_count_guard",
  "corpus_index_projection_intents.corpus_index_projection_intents_insert_guard",
  "corpus_index_projection_intents.corpus_index_projection_intents_update_guard",
  "corpus_index_projection_states.corpus_index_projection_states_delete_guard",
  "corpus_index_projection_states.corpus_index_projection_states_guard",
  "corpus_index_projection_states.corpus_index_projection_states_work_guard",
  "entities.entities_refresh_display_name_after_write",
  "fields.fields_refresh_entity_display_name_after_write",
  "legislation_documents.legislation_documents_projection_epoch_monotonic",
  "organization_settings.organization_settings_sync_memory_extraction_queue",
  "properties.properties_derive_kinds",
  "search_documents.search_documents_clear_preview_generation",
  "workspace_search_documents.workspace_search_documents_clear_preview_generation",
  "workspaces.stella_delete_source_matter_memories",
] as const;

const NAME = String.raw`"?(\w+)"?`;
const TABLE = String.raw`(?:"?public"?\.)?"?(\w+)"?`;
const CREATE_TRIGGER = new RegExp(
  String.raw`^CREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?TRIGGER\s+${NAME}[\s\S]*?\bON\s+${TABLE}`,
  "iu",
);
const DROP_TRIGGER = new RegExp(
  String.raw`^DROP\s+TRIGGER\s+(?:IF\s+EXISTS\s+)?${NAME}\s+ON\s+${TABLE}`,
  "iu",
);
const DROP_TABLE =
  /^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([^;]+?)(?:\s+CASCADE)?\s*;?$/iu;

/** `table.trigger` from a match whose groups are the trigger, then the table. */
const triggerKey = (match: RegExpExecArray | null): string | undefined => {
  const trigger = match?.[1];
  const table = match?.[2];
  return trigger === undefined || table === undefined
    ? undefined
    : `${table}.${trigger}`;
};

/**
 * The last migration whose triggers may be allowlisted. A trigger created by
 * a later migration is installed in the test database from the start.
 */
const ALLOWLIST_CLOSED_AFTER_MIGRATION =
  "20260926190000_chat_turn_cancel_requested_at";

/**
 * The triggers left in place after every migration runs, in order, each with
 * the migration that last created it.
 */
const triggersDefinedByMigrations = (): Map<string, string> => {
  const defined = new Map<string, string>();
  const migrations = readdirSync(DRIZZLE_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .toSorted();
  for (const migration of migrations) {
    const migrationSql = readFileSync(
      nodePath.join(DRIZZLE_DIR, migration, "migration.sql"),
      "utf-8",
    );
    const statements = migrationSql
      .split("--> statement-breakpoint")
      .map((statement) => statement.replace(/^[ \t]*--[^\n]*/gmu, "").trim());
    if (migration === "20261020000100_stored_keys_organization_scope") {
      const organizationKeyTrigger =
        /CREATE TRIGGER user_files_organization_key_guard[\s\S]*?;/u.exec(
          migrationSql,
        );
      if (organizationKeyTrigger !== null) {
        statements.push(organizationKeyTrigger[0]);
      }
    }
    for (const statement of statements) {
      const created = triggerKey(CREATE_TRIGGER.exec(statement));
      if (created !== undefined) {
        defined.set(created, migration);
      }
      const dropped = triggerKey(DROP_TRIGGER.exec(statement));
      if (dropped !== undefined) {
        defined.delete(dropped);
      }
      const droppedTables = DROP_TABLE.exec(statement)?.[1];
      if (droppedTables !== undefined) {
        for (const table of droppedTables.split(",")) {
          const name = table
            .trim()
            .replaceAll('"', "")
            .replace(/^public\./u, "");
          for (const trigger of [...defined.keys()]) {
            if (trigger.startsWith(`${name}.`)) {
              defined.delete(trigger);
            }
          }
        }
      }
    }
  }
  return defined;
};

let client: PGlite;
let installed: Set<string>;
const defined = triggersDefinedByMigrations();
const allowlisted = new Set<string>(TRIGGERS_NOT_INSTALLED_IN_TESTS);

beforeAll(async () => {
  client = await createTestPglite();
  const { rows } = await client.query<{ trigger: string }>(
    `SELECT c.relname || '.' || t.tgname AS trigger
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
      WHERE NOT t.tgisinternal`,
  );
  // The seeding guard is a test-only check every test database installs on
  // purpose (`helpers/corpus-projection-seeding-guard.ts`); no migration
  // defines it.
  installed = new Set(
    rows
      .map((row) => row.trigger)
      .filter(
        (trigger) =>
          !trigger.endsWith(`.${CORPUS_PROJECTION_SEEDING_GUARD_TRIGGER}`),
      ),
  );
}, 120_000);

afterAll(async () => {
  await client.close();
});

describe("migration triggers in the test database", () => {
  test("every trigger the migrations define is installed or allowlisted", () => {
    const missing = [...defined.keys()]
      .filter((trigger) => !installed.has(trigger) && !allowlisted.has(trigger))
      .toSorted();

    expect(
      missing,
      `Install these triggers in the test database (see pglite-schema.ts): ${missing.join(", ")}`,
    ).toEqual([]);
  });

  test("the allowlist only shrinks", () => {
    const stale = [...allowlisted]
      .filter((trigger) => installed.has(trigger) || !defined.has(trigger))
      .toSorted();

    expect(
      stale,
      `These TRIGGERS_NOT_INSTALLED_IN_TESTS entries are installed now, or no longer defined by a migration: ${stale.join(", ")}. Remove them.`,
    ).toEqual([]);
  });

  test("the allowlist takes no trigger from a newer migration", () => {
    const tooNew = [...allowlisted]
      .filter((trigger) => {
        const migration = defined.get(trigger);
        return (
          migration !== undefined &&
          migration > ALLOWLIST_CLOSED_AFTER_MIGRATION
        );
      })
      .toSorted();

    expect(
      tooNew,
      `A trigger created after ${ALLOWLIST_CLOSED_AFTER_MIGRATION} is installed in the test database, not allowlisted: ${tooNew.join(", ")}`,
    ).toEqual([]);
  });

  test("the test database installs no trigger the migrations do not define", () => {
    const undefinedTriggers = [...installed]
      .filter((trigger) => !defined.has(trigger))
      .toSorted();

    expect(undefinedTriggers).toEqual([]);
  });

  test("the migration walk finds the triggers", () => {
    // A parser that matched nothing would satisfy every assertion above.
    expect(defined.size).toBeGreaterThan(50);
    expect(installed.size).toBeGreaterThan(25);
    expect(readdirSync(DRIZZLE_DIR)).toContain(
      ALLOWLIST_CLOSED_AFTER_MIGRATION,
    );
  });
});

test("the stored name projection preserves empty task names", async () => {
  const migration = readFileSync(
    nodePath.join(
      DRIZZLE_DIR,
      "20261201195700_task_display_name",
      "migration.sql",
    ),
    "utf-8",
  );
  await client.exec(migration);
  const { rows } = await client.query<{
    unnamedTask: string;
    namedTask: string;
  }>(`
    SELECT stella_entity_display_name('', 'task', NULL, NULL) AS "unnamedTask",
           stella_entity_display_name('Prepare filing', 'task', NULL, NULL) AS "namedTask"
  `);
  expect(rows).toEqual([{ unnamedTask: "", namedTask: "Prepare filing" }]);
});
