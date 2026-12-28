import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

test("firm tool choices expand in place and the application can only read its firm's service keys", async () => {
  await using db = await PGlite.create();
  await db.exec(`
    CREATE ROLE stella;
    CREATE TABLE organization(id text PRIMARY KEY);
    CREATE TABLE "user"(id text PRIMARY KEY);
    CREATE TABLE organization_settings(organization_id varchar(128) PRIMARY KEY,web_search_api_key_encrypted bytea);
    INSERT INTO organization VALUES ('first'),('second');
    INSERT INTO "user" VALUES ('actor');
    INSERT INTO organization_settings VALUES ('first',decode('1234','hex'));
  `);
  const sql = await Bun.file(
    new URL(
      "../../drizzle/20261228125837_firm_tool_services/migration.sql",
      import.meta.url,
    ),
  ).text();
  await db.exec(`BEGIN;${sql}\nCOMMIT;`);
  expect(
    (
      await db.query(
        "SELECT translate_service,search_service,read_service,encode(web_search_api_key_encrypted,'hex') AS original FROM organization_settings",
      )
    ).rows,
  ).toEqual([
    {
      translate_service: null,
      search_service: null,
      read_service: null,
      original: "1234",
    },
  ]);
  await db.exec(`
    UPDATE organization_settings SET search_service='exa',read_service='native';
    INSERT INTO organization_tool_credentials(organization_id,supplier,ciphertext,iv,region,updated_by)
      VALUES ('first','exa','one','first-iv','eu','actor');
  `);
  const read =
    "SELECT organization_id,region,updated_by FROM organization_tool_credentials";
  expect(
    await rejectionOf(
      db.exec("UPDATE organization_tool_credentials SET region=null"),
    ),
  ).toMatchObject({ code: "23514" });
  expect(
    await rejectionOf(
      db.exec(
        "INSERT INTO organization_tool_credentials SELECT * FROM organization_tool_credentials",
      ),
    ),
  ).toMatchObject({ code: "23505" });
  await db.exec("SET ROLE stella; SET app.organization_id='first';");
  expect((await db.query(read)).rows).toEqual([
    { organization_id: "first", region: "eu", updated_by: "actor" },
  ]);
  for (const statement of [
    "UPDATE organization_tool_credentials SET region='standard'",
    "DELETE FROM organization_tool_credentials",
    "INSERT INTO organization_tool_credentials SELECT * FROM organization_tool_credentials",
  ]) {
    expect(await rejectionOf(db.exec(statement))).toMatchObject({
      code: "42501",
    });
  }
  await db.exec("SET app.organization_id='second';");
  expect((await db.query(read)).rows).toEqual([]);
  await db.exec(`RESET ROLE; DELETE FROM "user" WHERE id='actor';`);
  expect((await db.query(read)).rows).toEqual([
    { organization_id: "first", region: "eu", updated_by: null },
  ]);
  await db.exec("DELETE FROM organization WHERE id='first';");
  expect((await db.query(read)).rows).toEqual([]);
});
