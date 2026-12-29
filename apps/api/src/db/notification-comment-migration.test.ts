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

  const comment = await statementsOf("20261226162611_notification_comment");
  await db.exec(`BEGIN;\n${comment.join("\n")}\nCOMMIT;`);
  await asRecipient(
    db,
    `INSERT INTO notifications (id) VALUES ('${FILED_BETWEEN}')`,
  );

  // The registry's own changes to the table; its triggers derive the gate of
  // later writes and are covered where the whole schema is installed.
  const registry = await statementsOf(
    "20261226162613_entity_feature_gate_registry",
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

const REFUSED_EMAIL = "00000000-0000-4000-8000-000000000003";
const REFUSED_EMAIL_LATER = "00000000-0000-4000-8000-000000000004";
const KEPT_DRAFT = "00000000-0000-4000-8000-000000000005";

test("a refused email's notification outlives the kept drafts migration, and can still be filed after it", async () => {
  await using db = await PGlite.create();
  await db.exec(
    "CREATE TABLE notifications (id uuid PRIMARY KEY, kind text NOT NULL, entity_type text)",
  );
  const checksOf = async (name: string) => {
    const statements = (await statementsOf(name)).filter((statement) =>
      statement.includes('ALTER TABLE "notifications"'),
    );
    // Each of the two checks is dropped and added again.
    expect(statements).toHaveLength(4);
    await db.exec(`BEGIN;\n${statements.join("\n")}\nCOMMIT;`);
  };
  const file = async (id: string, kind: string, entityType: string) =>
    await db.query("INSERT INTO notifications VALUES ($1, $2, $3)", [
      id,
      kind,
      entityType,
    ]);

  await checksOf("20261229065128_inbound_email_refused");
  await file(REFUSED_EMAIL, "inbound_email_refused", "correspondence_drop");
  await checksOf("20261229114243_kept_edit_drafts");
  await db.exec(`
    ALTER TABLE notifications VALIDATE CONSTRAINT notifications_kind_check;
    ALTER TABLE notifications VALIDATE CONSTRAINT notifications_entity_type_check;
  `);
  await file(
    REFUSED_EMAIL_LATER,
    "inbound_email_refused",
    "correspondence_drop",
  );
  await file(KEPT_DRAFT, "draft_kept", "recovery_draft");

  expect(
    (await db.query("SELECT * FROM notifications ORDER BY id")).rows,
  ).toEqual([
    {
      id: REFUSED_EMAIL,
      kind: "inbound_email_refused",
      entity_type: "correspondence_drop",
    },
    {
      id: REFUSED_EMAIL_LATER,
      kind: "inbound_email_refused",
      entity_type: "correspondence_drop",
    },
    { id: KEPT_DRAFT, kind: "draft_kept", entity_type: "recovery_draft" },
  ]);
});
