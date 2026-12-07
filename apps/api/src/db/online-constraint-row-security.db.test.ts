import { PGlite } from "@electric-sql/pglite";
import { describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { readConstraintValidated } from "./online-constraint-completion";
import {
  createUngatedTableGateForTests,
  OnlineConstraintViolatedError,
  validateOnlineConstraints,
} from "./online-ddl";
import type { OnlineMigrationConnection } from "./online-migration-connection";

const ORGANIZATIONS = ["org-a", "org-b"] as const;
const CLIENT_FK = "invoices_client_fk";
const CREDITED_FK = "invoice_lines_credited_fk";

const connectionOver = (database: PGlite): OnlineMigrationConnection => ({
  execute: async (query, params = []) => {
    await database.query(query, [...params]);
  },
  query: async (query, params = []) =>
    (await database.query(query, [...params])).rows,
  release: () => {},
});

/**
 * The deployed shape: the migrating login owns every table, holds neither
 * SUPERUSER nor BYPASSRLS, and forces row security on itself, each policy
 * reaching one organization. Every organization has a client with an invoice
 * and an invoice line crediting another line of the same organization.
 */
const ownerDatabase = async ({ danglingLine }: { danglingLine: boolean }) => {
  const database = new PGlite();
  await database.exec(`
    CREATE ROLE stella_owner NOSUPERUSER NOBYPASSRLS;
    GRANT ALL ON SCHEMA public TO stella_owner;
    SET ROLE stella_owner;
    CREATE TABLE contacts (id text PRIMARY KEY, organization_id text NOT NULL);
    CREATE TABLE invoices (id text PRIMARY KEY, organization_id text NOT NULL, client_id text);
    CREATE TABLE invoice_lines (id text PRIMARY KEY, organization_id text NOT NULL, credited_line_id text);
  `);
  for (const table of ["contacts", "invoice_lines"]) {
    await database.exec(`
      ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
      ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
      CREATE POLICY ${table}_organization ON ${table}
        USING (organization_id = current_setting('app.organization_id', true))
        WITH CHECK (organization_id = current_setting('app.organization_id', true));
    `);
  }
  for (const organization of ORGANIZATIONS) {
    await database.exec(`
      SET app.organization_id = '${organization}';
      INSERT INTO contacts VALUES ('${organization}-client', '${organization}');
      INSERT INTO invoices VALUES ('${organization}-invoice', '${organization}', '${organization}-client');
      INSERT INTO invoice_lines VALUES
        ('${organization}-line', '${organization}', NULL),
        ('${organization}-credit', '${organization}', '${organization}-line');
    `);
  }
  if (danglingLine) {
    await database.exec(`
      SET app.organization_id = 'org-b';
      INSERT INTO invoice_lines VALUES ('org-b-orphan', 'org-b', 'deleted-line');
    `);
  }
  // The online phase sets no organization.
  await database.exec(`
    RESET app.organization_id;
    ALTER TABLE invoices ADD CONSTRAINT ${CLIENT_FK}
      FOREIGN KEY (client_id) REFERENCES contacts (id) NOT VALID;
    ALTER TABLE invoice_lines ADD CONSTRAINT ${CREDITED_FK}
      FOREIGN KEY (credited_line_id) REFERENCES invoice_lines (id) NOT VALID;
  `);
  return database;
};

const validated = async (database: PGlite, tableName: string, name: string) =>
  await readConstraintValidated({
    connection: connectionOver(database),
    tableName,
    constraintName: name,
    reader: "test",
  });

const forcedTables = async (database: PGlite) =>
  (
    await database.query<{ relname: string }>(
      "SELECT relname FROM pg_class WHERE relforcerowsecurity ORDER BY relname",
    )
  ).rows.map(({ relname }) => relname);

const validateOnline = async (
  database: PGlite,
  constraint: { tableName: string; constraintName: string },
) => {
  const connection = connectionOver(database);
  return await validateOnlineConstraints({
    connection,
    tables: createUngatedTableGateForTests(connection),
    constraints: [constraint],
  });
};

describe("online foreign key validation under forced row security", () => {
  test("a bare VALIDATE misreads both sides as the owner, which is what the online path replaces", async () => {
    await using valid = await ownerDatabase({ danglingLine: false });
    expect(
      String(
        await rejectionOf(
          valid.exec(`ALTER TABLE invoices VALIDATE CONSTRAINT ${CLIENT_FK}`),
        ),
      ),
    ).toContain(`violates foreign key constraint "${CLIENT_FK}"`);

    await using dangling = await ownerDatabase({ danglingLine: true });
    await dangling.exec(
      `ALTER TABLE invoice_lines VALIDATE CONSTRAINT ${CREDITED_FK}`,
    );
    expect(await validated(dangling, "invoice_lines", CREDITED_FK)).toBe(true);
  });

  test("validates a key into a forced table across every organization", async () => {
    await using database = await ownerDatabase({ danglingLine: false });
    expect(
      await validateOnline(database, {
        tableName: "invoices",
        constraintName: CLIENT_FK,
      }),
    ).toEqual({ type: "complete" });
    expect(
      await validateOnline(database, {
        tableName: "invoice_lines",
        constraintName: CREDITED_FK,
      }),
    ).toEqual({ type: "complete" });
    expect(await validated(database, "invoices", CLIENT_FK)).toBe(true);
    expect(await validated(database, "invoice_lines", CREDITED_FK)).toBe(true);
    expect(await forcedTables(database)).toEqual(["contacts", "invoice_lines"]);
    // The owner, still without an organization, reads no row afterwards.
    expect((await database.query("SELECT id FROM contacts")).rows).toEqual([]);
  });

  test("checks referencing rows the owner's policy hides", async () => {
    await using database = await ownerDatabase({ danglingLine: true });
    const rejection = await rejectionOf(
      validateOnline(database, {
        tableName: "invoice_lines",
        constraintName: CREDITED_FK,
      }),
    );
    if (!(rejection instanceof OnlineConstraintViolatedError)) {
      expect(rejection).toBeInstanceOf(OnlineConstraintViolatedError);
      return;
    }
    expect(rejection.tableName).toBe("invoice_lines");
    expect(rejection.constraintName).toBe(CREDITED_FK);
    expect(String(rejection.cause)).toContain(
      `violates foreign key constraint "${CREDITED_FK}"`,
    );
    expect(await validated(database, "invoice_lines", CREDITED_FK)).toBe(false);
    expect(await forcedTables(database)).toEqual(["contacts", "invoice_lines"]);
  });
});
