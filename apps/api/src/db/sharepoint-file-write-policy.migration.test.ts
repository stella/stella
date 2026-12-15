import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "bun:test";

const migrations = [
  "20260728120000_sharepoint_connections",
  "20261120134500_sharepoint_calendar_capability",
  "20261211213512_sharepoint_file_write_policy",
].map(
  (name) => new URL(`../../drizzle/${name}/migration.sql`, import.meta.url),
);

const setUp = async () => {
  const db = await PGlite.create();
  await db.exec(`
    CREATE ROLE stella;
    CREATE TABLE organization (id varchar(128) PRIMARY KEY);
    CREATE TABLE "user" (id text PRIMARY KEY);
    CREATE TABLE organization_settings (organization_id varchar(128) PRIMARY KEY);
    CREATE TABLE entity_versions (id uuid PRIMARY KEY);
    INSERT INTO organization VALUES ('org-a'), ('org-b');
    INSERT INTO organization_settings VALUES ('org-a'), ('org-b');
  `);
  const texts = await Promise.all(
    migrations.map(async (migration) => await Bun.file(migration).text()),
  );
  await db.exec(texts.map((text) => `BEGIN;\n${text}\nCOMMIT;`).join("\n"));
  await db.exec(`
    UPDATE organization_settings
       SET sharepoint_connection_enabled = true,
           microsoft365_calendar_read_enabled = true,
           sharepoint_file_write_enabled = true;
  `);
  return db;
};

const policies = async (db: PGlite) =>
  (
    await db.query(`
      SELECT organization_id, microsoft365_calendar_read_enabled AS calendar,
             sharepoint_file_write_enabled AS write
        FROM organization_settings ORDER BY organization_id
    `)
  ).rows;

test("turning files off clears the write opt-in for old and selective writers", async () => {
  await using db = await setUp();

  // An older task writes only the file opt-in and sets no marker; a
  // selective write names its organization and keeps the calendar.
  await db.exec(`
    BEGIN;
    UPDATE organization_settings
       SET sharepoint_connection_enabled = false
     WHERE organization_id = 'org-a';
    SELECT set_config('app.microsoft365_capability_policy_org', 'org-b', true);
    UPDATE organization_settings
       SET sharepoint_connection_enabled = false,
           microsoft365_calendar_read_enabled = true,
           sharepoint_file_write_enabled = true
     WHERE organization_id = 'org-b';
    COMMIT;
  `);

  expect(await policies(db)).toEqual([
    { organization_id: "org-a", calendar: false, write: false },
    { organization_id: "org-b", calendar: true, write: false },
  ]);
});

test("the write opt-in cannot hold without the file opt-in", async () => {
  await using db = await setUp();
  await db.exec(`
    UPDATE organization_settings SET sharepoint_connection_enabled = false;
  `);

  // bun-types declares `.rejects.toThrow` as void; capture each rejection.
  const refusal = async (sql: string) =>
    await db
      .exec(sql)
      .then(() => "accepted")
      .catch((error: unknown) =>
        error instanceof Error ? error.message : "refused",
      );
  expect(
    await refusal(`
      UPDATE organization_settings
         SET sharepoint_file_write_enabled = true
       WHERE organization_id = 'org-a';
    `),
  ).toContain("organization_settings_sharepoint_file_write_check");
  expect(
    await refusal(`
      INSERT INTO organization (id) VALUES ('org-c');
      INSERT INTO organization_settings (
        organization_id, sharepoint_file_write_enabled
      ) VALUES ('org-c', true);
    `),
  ).toContain("organization_settings_sharepoint_file_write_check");
});
