import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import {
  integer,
  jsonb as stockJsonb,
  pgTable,
  timestamp,
} from "drizzle-orm/pg-core";

import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { withIsolatedPostgresCluster } from "@/api/tests/isolated-postgres-cluster";

import { jsonb, timestamptz } from "./columns";

const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const describePostgres = describe.skipIf(!runPostgresTests);

// The same physical columns, declared once with the stock pg-core types and
// once with the owned ones. A row either writer stored must look the same to
// Postgres and read back the same through either declaration.
const stockTable = pgTable("column_wire", {
  id: integer("id").primaryKey(),
  // oxlint-disable-next-line require-custom-jsonb-column/require-custom-jsonb-column -- compares the stock column with the owned one
  value: stockJsonb("value"),
  // oxlint-disable-next-line require-timestamptz-column/require-timestamptz-column -- compares the stock column with the owned one
  at: timestamp("at", { withTimezone: true }),
});
const ownedTable = pgTable("column_wire", {
  id: integer("id").primaryKey(),
  value: jsonb("value"),
  at: timestamptz("at"),
});

const VALUES: readonly unknown[] = [
  { name: "object", count: 2, flag: true },
  ["array", 1, null, { nested: [1, 2] }],
  "plain text",
  '{"looks":"like an object"}',
  "[1, 2]",
  42,
  -1.5,
  true,
  false,
  null,
  { deep: { list: [{ a: "b" }, []], empty: {} } },
];

const AT = new Date("2026-03-29T01:30:00.123Z");

type Stored = {
  id: number;
  kind: string | null;
  text: string | null;
  at: string | null;
};

// The one intended read difference: a stored top-level JSON string whose text
// opens like an object or array comes back parsed from the owned column, where
// the stock column returns the string. Every column declared with `jsonb` holds
// an object or array, so only a double-encoded value can look like that, and
// decoding it is the owned column's designed behaviour: the stock read would
// hand the caller a string that breaks the column's declared type.
const JSON_LOOKING_STRINGS = new Set(
  VALUES.flatMap((value, id) =>
    typeof value === "string" && /^[{[]/u.test(value.trimStart()) ? [id] : [],
  ),
);

describePostgres("owned jsonb and timestamptz columns on the wire", () => {
  // timeout: starts a throwaway PostgreSQL cluster for the comparison
  test("store and read back exactly what the stock columns do", async () => {
    await withIsolatedPostgresCluster(
      {
        prefix: "stella-column-wire",
        database: "stella",
        user: "column_wire",
        password: "fixture",
      },
      async (url) => {
        await withGatedTestClients(url, async ({ openClient }) => {
          const { db } = openClient();
          await db.execute(
            sql.raw(
              "CREATE TABLE column_wire (id integer PRIMARY KEY, value jsonb, at timestamptz)",
            ),
          );
          const stored = async (): Promise<Stored[]> => {
            const result = await db.execute<Stored>(
              sql.raw(
                "SELECT id, jsonb_typeof(value) AS kind, value::text AS text, at::text AS at FROM column_wire ORDER BY id",
              ),
            );
            return [...result];
          };

          // Stock writes first.
          await db
            .insert(stockTable)
            .values(VALUES.map((value, id) => ({ id, value, at: AT })));
          const stockStored = await stored();
          const stockReadByStock = await db
            .select()
            .from(stockTable)
            .orderBy(stockTable.id);
          const stockReadByOwned = await db
            .select()
            .from(ownedTable)
            .orderBy(ownedTable.id);

          // Then the owned writes, over a cleared table.
          await db.execute(sql.raw("TRUNCATE column_wire"));
          await db
            .insert(ownedTable)
            .values(VALUES.map((value, id) => ({ id, value, at: AT })));
          const ownedStored = await stored();
          const ownedReadByOwned = await db
            .select()
            .from(ownedTable)
            .orderBy(ownedTable.id);

          // Both writers store the same JSON type, text and instant.
          expect(ownedStored).toEqual(stockStored);
          expect(stockReadByStock.map(({ value }) => value)).toEqual([
            ...VALUES,
          ]);
          expect(stockReadByStock.map(({ at }) => at)).toEqual(
            VALUES.map(() => AT),
          );
          // Either declaration reads a row either writer stored the same way,
          // except the intended difference above, asserted value by value.
          const parsedByOwned = stockReadByStock.map((row) =>
            JSON_LOOKING_STRINGS.has(row.id) && typeof row.value === "string"
              ? { ...row, value: JSON.parse(row.value) as unknown }
              : row,
          );
          expect(stockReadByOwned).toEqual(parsedByOwned);
          expect(ownedReadByOwned).toEqual(parsedByOwned);
          expect(JSON_LOOKING_STRINGS.size).toBe(2);
        });
      },
    );
  }, 600_000);
});
