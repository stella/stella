import { PGlite } from "@electric-sql/pglite";
import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { user } from "@/api/db/auth-schema";
import {
  emailColumnMatches,
  normalizeEmail,
} from "@/api/lib/email/normalized-email";
import { isRecord } from "@/api/lib/type-guards";

import userEmailLower from "../../db/online-migration-entries/indexes-user-email-lower-idx";

/**
 * Account lookups by address (`emailColumnMatches(user.email, ...)`: the
 * auto-connect member, the MCP member selector and the review reset) read
 * the lower(email) index the online entry builds, not the table.
 *
 * Measured on real rows: ANALYZE gathers the expression's statistics as
 * production does.
 */

const ROWS = 20_000;
const INDEX =
  userEmailLower.values.at(0) ?? panic("the entry builds one index");

let client: PGlite;
const dialect = new PgDialect();

// timeout: seeds and analyzes 20,000 accounts.
beforeAll(
  async () => {
    client = new PGlite();
    await client.exec(`
      CREATE TABLE "user" (
        id text PRIMARY KEY, email text NOT NULL UNIQUE,
        email_verified boolean NOT NULL DEFAULT false
      );
      INSERT INTO "user"
        SELECT 'user-' || n, 'Member.' || n || '@harbrook.example', n % 2 = 0
          FROM generate_series(1, ${String(ROWS)}) AS n;
    `);
    await client.query(INDEX.createSql);
    await client.exec(`ANALYZE "user";`);
  },
  { timeout: 120_000 },
);

afterAll(async () => {
  await client.close();
});

/** The indexes a statement's plan reads, by name. */
const indexesRead = async (statement: SQL): Promise<string[]> => {
  const { sql: text, params } = dialect.sqlToQuery(statement);
  const { rows } = await client.query<{ "QUERY PLAN": unknown }>(
    `EXPLAIN (FORMAT JSON) ${text}`,
    params,
  );
  const names: string[] = [];
  const walk = (node: unknown): void => {
    if (!isRecord(node)) {
      return;
    }
    const name = node["Index Name"];
    if (typeof name === "string") {
      names.push(name);
    }
    const children = node["Plans"];
    if (Array.isArray(children)) {
      for (const child of children) {
        walk(child);
      }
    }
  };
  const explained = rows.at(0)?.["QUERY PLAN"];
  const plan = Array.isArray(explained) ? explained.at(0) : undefined;
  walk(isRecord(plan) ? plan["Plan"] : undefined);
  return names;
};

test("an account lookup by address reads the lower(email) index", async () => {
  expect(
    await indexesRead(sql`
      SELECT ${user.id}, ${user.emailVerified} FROM ${user}
       WHERE ${emailColumnMatches(user.email, normalizeEmail("MEMBER.77@harbrook.example"))}
    `),
  ).toEqual([INDEX.name]);
});

test("the built index matches the definition the online phase checks", async () => {
  const { rows } = await client.query<{ definition: string }>(
    `SELECT pg_get_indexdef(indexrelid) AS definition
       FROM pg_index WHERE indexrelid = $1::regclass`,
    [INDEX.name],
  );
  expect(rows.at(0)?.definition).toEndWith(INDEX.definitionBody);
});
