import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import nodePath from "node:path";

/**
 * The owner-scope migration applied to billing tables in their
 * pre-migration shape. The shared test database boots the current schema,
 * so only this suite can hold rows written before scopes existed and prove
 * what the deployment does to them: every row survives unchanged, reads as a
 * matter row, and satisfies the owner checks the online entry validates.
 *
 * Only the columns the migration reads or constrains are declared.
 */

const MIGRATION_FILE = nodePath.resolve(
  import.meta.dir,
  "../../drizzle/20261129130000_firm_client_rate_cards/migration.sql",
);

const PRE_MIGRATION_SCHEMA = `
CREATE ROLE stella;
CREATE TABLE workspaces (id uuid PRIMARY KEY, organization_id text NOT NULL);
CREATE TABLE contacts (
  id uuid PRIMARY KEY,
  organization_id text NOT NULL,
  CONSTRAINT contacts_org_id_unique UNIQUE (organization_id, id)
);
CREATE TABLE billing_codes (
  id uuid PRIMARY KEY,
  organization_id text NOT NULL,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  type text NOT NULL,
  code varchar(20) NOT NULL,
  label varchar(256) NOT NULL
);
CREATE TABLE rate_tables (
  id uuid PRIMARY KEY,
  organization_id text NOT NULL,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name varchar(256) NOT NULL,
  currency varchar(3) NOT NULL,
  is_default boolean NOT NULL DEFAULT false,
  client_id uuid
);
CREATE TABLE rate_entries (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  rate_table_id uuid NOT NULL REFERENCES rate_tables(id) ON DELETE CASCADE,
  activity_code_id uuid REFERENCES billing_codes(id),
  hourly_rate bigint NOT NULL
);
ALTER TABLE billing_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE rate_tables ENABLE ROW LEVEL SECURITY;
ALTER TABLE rate_entries ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON billing_codes, rate_tables, rate_entries TO stella;
`;

const ORG_A = "org-a";
const ORG_B = "org-b";
const MATTER_A = "00000000-0000-4000-8000-00000000000a";
const MATTER_B = "00000000-0000-4000-8000-00000000000b";
const CLIENT_A = "00000000-0000-4000-8000-0000000000c1";
const CLIENT_B = "00000000-0000-4000-8000-0000000000c2";

const PRE_MIGRATION_ROWS = `
INSERT INTO workspaces VALUES ('${MATTER_A}', '${ORG_A}'), ('${MATTER_B}', '${ORG_B}');
INSERT INTO contacts VALUES ('${CLIENT_A}', '${ORG_A}'), ('${CLIENT_B}', '${ORG_B}');
INSERT INTO billing_codes VALUES
  ('10000000-0000-4000-8000-000000000001', '${ORG_A}', '${MATTER_A}', 'activity', 'A101', 'Research'),
  ('10000000-0000-4000-8000-000000000002', '${ORG_B}', '${MATTER_B}', 'task', 'T1', 'Drafting');
INSERT INTO rate_tables VALUES
  ('20000000-0000-4000-8000-000000000001', '${ORG_A}', '${MATTER_A}', 'Standard', 'CZK', true, NULL),
  ('20000000-0000-4000-8000-000000000002', '${ORG_A}', '${MATTER_A}', 'Discounted', 'EUR', false, NULL),
  ('20000000-0000-4000-8000-000000000003', '${ORG_B}', '${MATTER_B}', 'Standard', 'USD', true, NULL);
INSERT INTO rate_entries VALUES
  ('30000000-0000-4000-8000-000000000001', '${MATTER_A}', '20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 450000),
  ('30000000-0000-4000-8000-000000000002', '${MATTER_A}', '20000000-0000-4000-8000-000000000002', NULL, 12000),
  ('30000000-0000-4000-8000-000000000003', '${MATTER_B}', '20000000-0000-4000-8000-000000000003', NULL, 30000);
`;

const SNAPSHOT_QUERIES = {
  billing_codes:
    "SELECT id, organization_id, workspace_id, type, code, label FROM billing_codes ORDER BY id",
  rate_tables:
    "SELECT id, organization_id, workspace_id, name, currency, is_default, client_id FROM rate_tables ORDER BY id",
  rate_entries:
    "SELECT id, workspace_id, rate_table_id, activity_code_id, hourly_rate FROM rate_entries ORDER BY id",
} as const;

type Snapshot = Record<keyof typeof SNAPSHOT_QUERIES, unknown[]>;

let database: PGlite;
let before: Snapshot;

const snapshot = async (): Promise<Snapshot> => ({
  billing_codes: (await database.query(SNAPSHOT_QUERIES.billing_codes)).rows,
  rate_tables: (await database.query(SNAPSHOT_QUERIES.rate_tables)).rows,
  rate_entries: (await database.query(SNAPSHOT_QUERIES.rate_entries)).rows,
});

const rejects = async (statement: string) => {
  const outcome = await database.exec(statement).then(
    () => "accepted",
    () => "rejected",
  );
  expect(outcome).toBe("rejected");
};

beforeAll(async () => {
  database = new PGlite();
  await database.exec(PRE_MIGRATION_SCHEMA);
  await database.exec(PRE_MIGRATION_ROWS);
  before = await snapshot();
  const statements = readFileSync(MIGRATION_FILE, "utf-8")
    .split("--> statement-breakpoint")
    .filter((statement) => statement.trim().length > 0);
  for (const statement of statements) {
    // Sequential on purpose: the policies reference the columns added first.
    await database.exec(statement);
  }
});

afterAll(async () => {
  await database.close();
});

test("every existing row survives unchanged", async () => {
  expect(await snapshot()).toEqual(before);
});

test("every existing table and code reads as a matter row", async () => {
  const scopes = await database.query<{ scope: string; rows: number }>(
    `SELECT scope, count(*)::int AS rows FROM (
       SELECT scope FROM rate_tables UNION ALL SELECT scope FROM billing_codes
     ) owned GROUP BY scope`,
  );
  expect(scopes.rows).toEqual([{ scope: "matter", rows: 5 }]);
});

test("existing rows satisfy the owner checks the online entry validates", async () => {
  for (const [table, constraint] of [
    ["billing_codes", "billing_codes_scope_owner_check"],
    ["rate_tables", "rate_tables_scope_owner_check"],
    ["rate_tables", "rate_tables_client_id_contacts_id_fk"],
    ["rate_tables", "rate_tables_client_organization_fk"],
  ] as const) {
    await database.exec(
      `ALTER TABLE ${table} VALIDATE CONSTRAINT ${constraint}`,
    );
  }
  const unvalidated = await database.query<{ name: string }>(
    `SELECT conname AS name FROM pg_constraint
      WHERE conname IN ('billing_codes_scope_owner_check',
        'rate_tables_scope_owner_check', 'rate_tables_client_id_contacts_id_fk',
        'rate_tables_client_organization_fk')
        AND NOT convalidated`,
  );
  expect(unvalidated.rows).toEqual([]);
});

test("a client card naming another organization's contact is refused", async () => {
  await rejects(
    `INSERT INTO rate_tables (id, organization_id, scope, client_id, name, currency)
     VALUES ('20000000-0000-4000-8000-0000000000e1', '${ORG_A}', 'client', '${CLIENT_B}', 'x', 'CZK')`,
  );
});

test("owner checks refuse every shape that names the wrong owner", async () => {
  await rejects(
    `INSERT INTO rate_tables (id, organization_id, scope, workspace_id, name, currency)
     VALUES ('20000000-0000-4000-8000-0000000000f1', '${ORG_A}', 'organization', '${MATTER_A}', 'x', 'CZK')`,
  );
  await rejects(
    `INSERT INTO rate_tables (id, organization_id, scope, name, currency)
     VALUES ('20000000-0000-4000-8000-0000000000f2', '${ORG_A}', 'matter', 'x', 'CZK')`,
  );
  await rejects(
    `INSERT INTO rate_tables (id, organization_id, scope, name, currency)
     VALUES ('20000000-0000-4000-8000-0000000000f3', '${ORG_A}', 'client', 'x', 'CZK')`,
  );
  await rejects(
    `INSERT INTO rate_tables (id, organization_id, scope, workspace_id, client_id, name, currency)
     VALUES ('20000000-0000-4000-8000-0000000000f4', '${ORG_A}', 'matter', '${MATTER_A}', '${CLIENT_A}', 'x', 'CZK')`,
  );
  await rejects(
    `INSERT INTO rate_tables (id, organization_id, scope, name, currency)
     VALUES ('20000000-0000-4000-8000-0000000000f5', '${ORG_A}', 'retainer', 'x', 'CZK')`,
  );
  await rejects(
    `INSERT INTO billing_codes (id, organization_id, scope, workspace_id, type, code, label)
     VALUES ('10000000-0000-4000-8000-0000000000f1', '${ORG_A}', 'organization', '${MATTER_A}', 'task', 'X', 'x')`,
  );
  await rejects(
    `INSERT INTO billing_codes (id, organization_id, scope, type, code, label)
     VALUES ('10000000-0000-4000-8000-0000000000f2', '${ORG_A}', 'matter', 'task', 'X', 'x')`,
  );
});

test("firm and client rows are organization data; their lines follow their table", async () => {
  await database.exec(`
    INSERT INTO rate_tables (id, organization_id, scope, name, currency, is_default) VALUES
      ('20000000-0000-4000-8000-0000000000a1', '${ORG_A}', 'organization', 'Firm', 'CZK', true),
      ('20000000-0000-4000-8000-0000000000b1', '${ORG_B}', 'organization', 'Firm', 'USD', true);
    INSERT INTO rate_tables (id, organization_id, scope, client_id, name, currency, is_default) VALUES
      ('20000000-0000-4000-8000-0000000000a2', '${ORG_A}', 'client', '${CLIENT_A}', 'Client', 'CZK', true);
    INSERT INTO rate_entries (id, rate_table_id, hourly_rate) VALUES
      ('30000000-0000-4000-8000-0000000000a1', '20000000-0000-4000-8000-0000000000a1', 300000),
      ('30000000-0000-4000-8000-0000000000a2', '20000000-0000-4000-8000-0000000000a2', 350000),
      ('30000000-0000-4000-8000-0000000000b1', '20000000-0000-4000-8000-0000000000b1', 20000);
    INSERT INTO billing_codes (id, organization_id, scope, type, code, label) VALUES
      ('10000000-0000-4000-8000-0000000000a1', '${ORG_A}', 'organization', 'activity', 'F1', 'Firm call'),
      ('10000000-0000-4000-8000-0000000000b1', '${ORG_B}', 'organization', 'activity', 'F1', 'Firm call');
  `);
  await database.exec(`
    SET ROLE stella;
    SELECT set_config('app.organization_id', '${ORG_A}', false);
  `);
  const visible = async (query: string) =>
    (await database.query<{ id: string }>(query)).rows.map(({ id }) => id);
  expect(
    await visible(
      "SELECT id FROM rate_tables WHERE workspace_id IS NULL ORDER BY id",
    ),
  ).toEqual([
    "20000000-0000-4000-8000-0000000000a1",
    "20000000-0000-4000-8000-0000000000a2",
  ]);
  expect(
    await visible(
      "SELECT id FROM rate_entries WHERE workspace_id IS NULL ORDER BY id",
    ),
  ).toEqual([
    "30000000-0000-4000-8000-0000000000a1",
    "30000000-0000-4000-8000-0000000000a2",
  ]);
  expect(
    await visible(
      "SELECT id FROM billing_codes WHERE workspace_id IS NULL ORDER BY id",
    ),
  ).toEqual(["10000000-0000-4000-8000-0000000000a1"]);
  // A matter row never passes the organization policy.
  expect(
    await visible("SELECT id FROM rate_tables WHERE workspace_id IS NOT NULL"),
  ).toEqual([]);
  // Writing another organization's firm row is refused.
  await rejects(
    `INSERT INTO rate_tables (id, organization_id, scope, name, currency)
     VALUES ('20000000-0000-4000-8000-0000000000b2', '${ORG_B}', 'organization', 'x', 'USD')`,
  );
  // A line cannot be attached to a table the caller cannot see.
  await rejects(
    `INSERT INTO rate_entries (id, rate_table_id, hourly_rate)
     VALUES ('30000000-0000-4000-8000-0000000000b2', '20000000-0000-4000-8000-0000000000b1', 1)`,
  );
  await database.exec("RESET ROLE");
});
