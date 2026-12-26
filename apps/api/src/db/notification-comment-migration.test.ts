import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "bun:test";

const BREAKPOINT = "--> statement-breakpoint";

const statementsOf = async (name: string) =>
  (
    await Bun.file(
      new URL(`../../drizzle/${name}/migration.sql`, import.meta.url),
    ).text()
  ).split(BREAKPOINT);

const STORED = "00000000-0000-4000-8000-000000000001";
const FILED_BETWEEN = "00000000-0000-4000-8000-000000000002";

/** What a task of the release before the migration does with its own rows. */
const asRecipient = async (db: PGlite, sql: string) => {
  await db.exec("SET ROLE stella");
  try {
    return (await db.query(sql)).rows;
  } finally {
    await db.exec("RESET ROLE");
  }
};

test("every notification stored before the migration stays visible and writable, and so do those filed while it rolls out", async () => {
  await using db = await PGlite.create();
  await db.exec(`
    CREATE ROLE stella;
    CREATE ROLE stella_entity_gate;
    CREATE TABLE comments (id uuid PRIMARY KEY);
    CREATE VIEW stella_authorized_workspaces AS
      SELECT NULL::uuid AS authorized_workspace_id WHERE false;
    CREATE TABLE notifications (id uuid PRIMARY KEY, read_at timestamptz);
    ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
    CREATE POLICY own_rows ON notifications TO stella USING (true) WITH CHECK (true);
    GRANT SELECT, INSERT, UPDATE, DELETE ON notifications TO stella;
    GRANT SELECT ON stella_authorized_workspaces TO stella;
    INSERT INTO notifications (id) VALUES ('${STORED}');
  `);

  const comment = await statementsOf("20261226124728_notification_comment");
  await db.exec(`BEGIN;\n${comment.join("\n")}\nCOMMIT;`);
  await asRecipient(
    db,
    `INSERT INTO notifications (id) VALUES ('${FILED_BETWEEN}')`,
  );

  // The registry's own changes to the table; its triggers derive the gate of
  // later writes and are covered where the whole schema is installed.
  const registry = await statementsOf(
    "20261226124730_entity_feature_gate_registry",
  );
  const onTable = registry.filter((statement) =>
    /ALTER TABLE public\."notifications"/u.test(statement),
  );
  expect(onTable).toHaveLength(3);
  await db.exec(`BEGIN;\n${onTable.join("\n")}\nCOMMIT;`);
  await db.exec(`
    ALTER TABLE notifications VALIDATE CONSTRAINT entity_feature_gate_states_check;
    ALTER TABLE notifications VALIDATE CONSTRAINT entity_feature_gate_ready_check;
  `);

  const all = [{ id: STORED }, { id: FILED_BETWEEN }];
  expect(
    await asRecipient(db, "SELECT id FROM notifications ORDER BY id"),
  ).toEqual(all);
  expect(
    await asRecipient(
      db,
      "UPDATE notifications SET read_at = now() RETURNING id",
    ),
  ).toHaveLength(all.length);
});
