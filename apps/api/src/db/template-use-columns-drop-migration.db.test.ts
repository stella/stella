import { PGlite } from "@electric-sql/pglite";
import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import nodePath from "node:path";

import { rejectionOf } from "@stll/property-testing/rejection";

/**
 * The template use column drop, applied to templates as deployments hold
 * them. The shared test database boots the current schema, where the columns
 * are gone, so only this file runs the drop against rows that still hold
 * them. Only what the migration reads and drops is declared.
 */

const MIGRATION_PATH = nodePath.resolve(
  import.meta.dir,
  "../../drizzle/20261209093649_drop_template_use_columns/migration.sql",
);

/** PGlite runs the file as one script; the breakpoints are the migrator's. */
const migrationSql = readFileSync(MIGRATION_PATH, "utf-8").replaceAll(
  "--> statement-breakpoint",
  "",
);

const TEMPLATE = "018f0000-0000-7000-8000-0000000000a1";

// One database for the file: a refused migration rolls back, so each case
// starts from the table as the release before the drop leaves it.
const db = new PGlite();
await db.exec(`
CREATE TABLE templates (
  id uuid PRIMARY KEY,
  use_count integer DEFAULT 0 NOT NULL,
  last_used_at timestamp with time zone
);`);

afterAll(async () => {
  await db.close();
});

const holding = async (values: {
  useCount: number;
  lastUsedAt: string | null;
}) => {
  await db.exec("DELETE FROM templates");
  await db.query(
    "INSERT INTO templates (id, use_count, last_used_at) VALUES ($1, $2, $3)",
    [TEMPLATE, values.useCount, values.lastUsedAt],
  );
};

/** Runs the migration as the migrator does: in one transaction. */
const migrate = async () => {
  await db.transaction(async (tx) => {
    await tx.exec(migrationSql);
  });
};

const columns = async () =>
  (
    await db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'templates' ORDER BY column_name`,
    )
  ).rows.map(({ column_name }) => column_name);

test("a counter the carry has not moved stops the drop and keeps its value", async () => {
  for (const values of [
    { useCount: 3, lastUsedAt: null },
    { useCount: 0, lastUsedAt: "2026-11-30T09:00:00Z" },
    { useCount: -1, lastUsedAt: null },
  ]) {
    await holding(values);

    expect(String(await rejectionOf(migrate()))).toContain(
      "templates.use_count or templates.last_used_at still holds a value",
    );

    expect(await columns(), JSON.stringify(values)).toEqual([
      "id",
      "last_used_at",
      "use_count",
    ]);
    const kept = await db.query<{
      use_count: number;
      last_used_at: Date | null;
    }>("SELECT use_count, last_used_at FROM templates WHERE id = $1", [
      TEMPLATE,
    ]);
    expect(kept.rows.at(0)?.use_count).toBe(values.useCount);
    expect(kept.rows.at(0)?.last_used_at?.toISOString() ?? null).toBe(
      values.lastUsedAt === null
        ? null
        : new Date(values.lastUsedAt).toISOString(),
    );
  }
});

// Last: it drops the columns the cases above need.
test("once every counter is moved, the drop removes both columns", async () => {
  await holding({ useCount: 0, lastUsedAt: null });

  await migrate();

  expect(await columns()).toEqual(["id"]);
});
