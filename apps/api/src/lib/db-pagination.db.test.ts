import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { pgTable, uuid } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";

import { timestamptz } from "@/api/db/columns";
import { createTimestampIdCursorCodec } from "@/api/lib/db-pagination";
import { executedRows } from "@/api/lib/db/executed-rows";

const keysetRows = pgTable("keyset_rows", {
  id: uuid().primaryKey(),
  createdAt: timestamptz("created_at").notNull(),
});

/** Neighbours one microsecond apart, and the same instant many times. */
const TIMESTAMPS = [
  "2026-01-01T00:00:00.000000Z",
  "2026-01-01T00:00:00.123455Z",
  "2026-01-01T00:00:00.123456Z",
  "2026-01-01T00:00:00.123457Z",
] as const;
const ID_SUFFIXES = ["01", "7f", "80", "ff"] as const;

const rows = TIMESTAMPS.flatMap((at, group) =>
  ID_SUFFIXES.map((suffix) => ({
    at,
    id: `00000000-0000-7000-8000-0000000${String(group)}00${suffix}`,
  })),
);

test("a cursor selects the rows after it by time, then id, in both directions", async () => {
  const client = new PGlite();
  try {
    const db = drizzle({ client });
    await client.exec(
      "CREATE TABLE keyset_rows (id uuid PRIMARY KEY, created_at timestamptz NOT NULL)",
    );
    await db.execute(
      sql`INSERT INTO keyset_rows (id, created_at) VALUES ${sql.join(
        rows.map(({ id, at }) => sql`(${id}::uuid, ${at}::timestamptz)`),
        sql`, `,
      )}`,
    );
    const codec = createTimestampIdCursorCodec({
      column: keysetRows.createdAt,
      brandId: (id) => id,
    });
    // Every row's own position, and every id at every other time.
    for (const at of TIMESTAMPS) {
      for (const { id } of rows) {
        for (const direction of ["ascending", "descending"] as const) {
          const cursor = codec.decode(codec.encode(at, id));
          expect(cursor).not.toBeNull();
          if (cursor === null) {
            return;
          }
          const position = codec.keysetAfter({
            cursor,
            idColumn: keysetRows.id,
            direction,
          });
          // db-await-in-loop: one embedded database answers each position
          const selected = executedRows(
            await db.execute(
              sql`SELECT id FROM ${keysetRows} WHERE ${position} ORDER BY id`,
            ),
          );
          const after = rows.filter((row) => {
            if (row.at !== at) {
              return direction === "ascending" ? row.at > at : row.at < at;
            }
            return direction === "ascending" ? row.id > id : row.id < id;
          });
          expect(selected).toEqual(
            after
              .map((row) => ({ id: row.id }))
              .toSorted((left, right) => (left.id < right.id ? -1 : 1)),
          );
        }
      }
    }
  } finally {
    await client.close();
  }
});
