import { PGlite } from "@electric-sql/pglite";
import { Result } from "better-result";
import { expect, test } from "bun:test";

import { getPgErrorCode } from "@/api/lib/pg-error";

import {
  LIBRARY_USAGE_ORGANIZATION_KEY_REPAIRS,
  LIBRARY_USAGE_ORGANIZATION_KEYS,
} from "./library-usage-org-keys";
import {
  createUngatedTableGateForTests,
  OnlineConstraintViolatedError,
} from "./online-ddl";
import type { OnlineTableGate } from "./online-ddl";
import type { OnlineMigrationConnection } from "./online-migration-connection";
import { LIBRARY_ITEM_ORGANIZATION_UNIQUE_INDEXES } from "./online-unique-indexes";

const SKILL = "00000000-0000-4000-8000-000000000001";
const STYLE = "00000000-0000-4000-8000-000000000002";
const USAGE = "00000000-0000-4000-8000-000000000010";
const OTHER_USAGE = "00000000-0000-4000-8000-000000000011";

const [SKILL_KEY] = LIBRARY_USAGE_ORGANIZATION_KEYS;
const [SKILL_REPAIR] = LIBRARY_USAGE_ORGANIZATION_KEY_REPAIRS;

const connectionOf = (database: PGlite) =>
  ({
    execute: async (query, params = []) => {
      await database.query(query, [...params]);
    },
    query: async (query, params = []) =>
      (await database.query(query, [...params])).rows,
    release: () => {},
  }) satisfies OnlineMigrationConnection;

/**
 * The tables as the schema migrations before this change left them: each
 * usage count references its skill and style set by id alone. The online
 * keys are built from their declarations, as the indexes phase does first.
 */
const seedLegacyTables = async (database: PGlite) => {
  await database.exec(`CREATE TABLE agent_skills (id uuid PRIMARY KEY, organization_id text NOT NULL);
CREATE TABLE style_sets (id uuid PRIMARY KEY, organization_id text NOT NULL);
CREATE TABLE library_usage_items (
  id uuid PRIMARY KEY,
  organization_id text NOT NULL,
  skill_id uuid CONSTRAINT library_usage_items_skill_id_agent_skills_id_fk REFERENCES agent_skills (id) ON DELETE CASCADE,
  style_set_id uuid CONSTRAINT library_usage_items_style_set_id_style_sets_id_fk REFERENCES style_sets (id) ON DELETE CASCADE
);
INSERT INTO agent_skills VALUES ('${SKILL}', 'first');
INSERT INTO style_sets VALUES ('${STYLE}', 'first');
INSERT INTO library_usage_items VALUES ('${USAGE}', 'first', '${SKILL}', NULL);`);
  for (const index of LIBRARY_ITEM_ORGANIZATION_UNIQUE_INDEXES) {
    // PGlite runs one session; the shape is the declaration's own.
    await database.exec(index.createSql.replace(" CONCURRENTLY", ""));
  }
};

const readReferences = async (database: PGlite) =>
  (
    await database.query<{ conname: string; definition: string }>(
      "SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid = 'library_usage_items'::regclass AND contype = 'f' ORDER BY conname",
    )
  ).rows;

const usageRows = async (database: PGlite) =>
  (await database.query("SELECT * FROM library_usage_items ORDER BY id")).rows;

test("each repair replaces its single-column reference with the organization one, validates it, and replays as a no-op", async () => {
  await using database = new PGlite();
  await seedLegacyTables(database);
  const connection = connectionOf(database);
  const tables = createUngatedTableGateForTests(connection);
  const rows = await usageRows(database);
  for (const repair of LIBRARY_USAGE_ORGANIZATION_KEY_REPAIRS) {
    expect(await repair.readCompletion(connection)).toEqual({
      type: "incomplete",
      reason: expect.stringContaining("has not replaced"),
    });
    expect(await repair.repair(connection, tables)).toEqual({
      type: "complete",
    });
    expect(await repair.readCompletion(connection)).toEqual({
      type: "complete",
    });
  }
  const installed = await readReferences(database);
  expect(installed).toEqual([
    {
      conname: "library_usage_items_skill_fk",
      definition:
        "FOREIGN KEY (skill_id, organization_id) REFERENCES agent_skills(id, organization_id) ON DELETE CASCADE",
    },
    {
      conname: "library_usage_items_style_set_fk",
      definition:
        "FOREIGN KEY (style_set_id, organization_id) REFERENCES style_sets(id, organization_id) ON DELETE CASCADE",
    },
  ]);
  for (const repair of LIBRARY_USAGE_ORGANIZATION_KEY_REPAIRS) {
    expect(await repair.repair(connection, tables)).toEqual({
      type: "complete",
    });
  }
  expect(await readReferences(database)).toEqual(installed);
  expect(await usageRows(database)).toEqual(rows);
});

test("a deferral between installation and validation resumes at the validation", async () => {
  await using database = new PGlite();
  await seedLegacyTables(database);
  const connection = connectionOf(database);
  const ungated = createUngatedTableGateForTests(connection);
  const steps: string[] = [];
  // Runs the installation, then holds the validation as a busy table would.
  const holdingValidation: OnlineTableGate = {
    run: async (request) => {
      steps.push(request.kind);
      return request.kind === "index_build"
        ? {
            type: "deferred",
            step: request.target.name,
            attempt: "not_started",
            retryAfterMs: 1,
          }
        : await ungated.run(request);
    },
  };
  expect(await SKILL_REPAIR?.repair(connection, holdingValidation)).toEqual({
    type: "deferred",
    step: SKILL_KEY.foreignKey.name,
    attempt: "not_started",
    retryAfterMs: 1,
  });
  expect(steps).toEqual(["index_repair", "index_build"]);
  // Installed NOT VALID: it checks new writes; startup reads it incomplete.
  expect(await SKILL_REPAIR?.readCompletion(connection)).toEqual({
    type: "incomplete",
    reason: `${SKILL_KEY.foreignKey.name} is not validated`,
  });
  expect(
    (await readReferences(database)).map(({ conname }) => conname),
  ).toEqual([
    "library_usage_items_skill_fk",
    "library_usage_items_style_set_id_style_sets_id_fk",
  ]);
  steps.length = 0;
  const resumed: OnlineTableGate = {
    run: async (request) => {
      steps.push(request.kind);
      return await ungated.run(request);
    },
  };
  expect(await SKILL_REPAIR?.repair(connection, resumed)).toEqual({
    type: "complete",
  });
  // Only the validation ran again.
  expect(steps).toEqual(["index_build"]);
  expect(await SKILL_REPAIR?.readCompletion(connection)).toEqual({
    type: "complete",
  });
});

test("a count naming another organization's skill stops validation with a typed error and keeps every row", async () => {
  await using database = new PGlite();
  await seedLegacyTables(database);
  // The single-column reference admitted it.
  await database.exec(
    `INSERT INTO library_usage_items VALUES ('${OTHER_USAGE}', 'second', '${SKILL}', NULL)`,
  );
  const connection = connectionOf(database);
  const tables = createUngatedTableGateForTests(connection);
  const rows = await usageRows(database);
  const stopped = await Result.tryPromise({
    try: async () => await SKILL_REPAIR?.repair(connection, tables),
    catch: (cause) => cause,
  });
  expect(stopped.isErr()).toBe(true);
  if (stopped.isErr()) {
    expect(stopped.error).toBeInstanceOf(OnlineConstraintViolatedError);
    // The operator's log names the row's key, and none of its other columns.
    expect(stopped.error).toMatchObject({
      constraintName: SKILL_KEY.foreignKey.name,
      tableName: "library_usage_items",
      blockingKey: `Key (skill_id, organization_id)=(${SKILL}, second) is not present in table "agent_skills".`,
    });
  }
  expect(await usageRows(database)).toEqual(rows);
  // Startup reads the state and boots; nothing panics.
  expect(await SKILL_REPAIR?.readCompletion(connection)).toEqual({
    type: "incomplete",
    reason: `${SKILL_KEY.foreignKey.name} is not validated`,
  });
  // The installed reference already refuses a new count across organizations.
  const refused = await Result.tryPromise({
    try: async () =>
      await database.exec(
        `INSERT INTO library_usage_items VALUES ('00000000-0000-4000-8000-000000000012', 'second', '${SKILL}', NULL)`,
      ),
    catch: (cause) => cause,
  });
  expect(refused.isErr() && getPgErrorCode(refused.error)).toBe("23503");
  // Once an operator corrects the row, the next run validates.
  await database.exec(
    `DELETE FROM library_usage_items WHERE id = '${OTHER_USAGE}'`,
  );
  expect(await SKILL_REPAIR?.repair(connection, tables)).toEqual({
    type: "complete",
  });
  expect(await SKILL_REPAIR?.readCompletion(connection)).toEqual({
    type: "complete",
  });
});

test("a missing key index is reported, never panicked on, and blocks the installation unchanged", async () => {
  await using database = new PGlite();
  await seedLegacyTables(database);
  await database.exec(`DROP INDEX ${SKILL_KEY.index.name}`);
  const connection = connectionOf(database);
  const before = await readReferences(database);
  const reason = `${SKILL_KEY.foreignKey.name}: index ${SKILL_KEY.index.name} is missing, stale or not ready; the indexes phase builds it first`;
  expect(await SKILL_REPAIR?.readCompletion(connection)).toEqual({
    type: "incomplete",
    reason,
  });
  const blocked = await Result.tryPromise({
    try: async () =>
      await SKILL_REPAIR?.repair(
        connection,
        createUngatedTableGateForTests(connection),
      ),
    catch: (cause) => cause,
  });
  expect(blocked.isErr() && blocked.error).toMatchObject({
    _tag: "TenantKeyBlockedError",
    message: reason,
  });
  expect(await readReferences(database)).toEqual(before);
});
