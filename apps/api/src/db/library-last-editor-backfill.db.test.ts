/**
 * The last-editor backfill names only the editor history supports: the
 * person behind an audit event that matches the item's `updated_at`, else the
 * creator of an item never changed since it was created, else no one, and
 * never an erased account. It writes nothing else, keeps an editor already
 * recorded, a second pass changes nothing, and a finished pass stays finished.
 * Only an item history can attribute is owed: a starter skill seeded later
 * never reopens a complete repair, while an audited edit a writer leaves
 * unstamped (the previous release, during a rollout) is owed and filled, even
 * when its transaction commits after the repair was seen complete.
 */

import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  type SQL,
  sql,
  type SQLChunk,
  TransactionRollbackError,
} from "drizzle-orm";

import type { Verdict } from "@stll/db-load-gate/health";

import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type {
  TestDatabase,
  TestDatabaseTransaction,
} from "@/api/tests/security/test-utils";

import { READ_COMMITTED_BEGIN } from "../lib/db/read-committed-unit";
import { isRecord } from "../lib/type-guards";
import { createLibraryLastEditorBackfills } from "./library-last-editor-backfill";

type FixtureIds = Awaited<ReturnType<typeof getRlsFixture>>["ids"];
let database: TestDatabase;
let ids: FixtureIds;
beforeAll(async () => {
  const fixture = await getRlsFixture();
  database = fixture.testDb;
  ids = fixture.ids;
});
afterAll(async () => {
  await releaseRlsFixture();
});

const NORMAL = { kind: "normal", signals: [] } satisfies Verdict;
const CREATED = "2026-03-01T10:00:00.000Z";
const EDITED = "2026-04-01T10:00:00.000Z";
/** An edit's audit event, a few milliseconds after its `updated_at`. */
const EDIT_EVENT = "2026-04-01T10:00:00.040Z";
/** An event the request recorded after its write, inside the window. */
const LATE_EVENT = "2026-04-01T10:00:30.000Z";
/** An event past the window: a change that left `updated_at` alone. */
const AFTER_WINDOW_EVENT = "2026-04-01T10:01:30.000Z";
/** An event a day before the last change: a later change went unrecorded. */
const STALE_EVENT = "2026-03-31T10:00:00.000Z";
/** A change of a skill's setting alone, as `skills.update` records it. */
const SETTING_CHANGE = '{"enabled":{"old":true,"new":false}}';

const translateTransactionControl = (query: string) => {
  switch (query) {
    case "BEGIN":
    case READ_COMMITTED_BEGIN:
      return "SAVEPOINT library_last_editor_backfill";
    case "COMMIT":
      return "RELEASE SAVEPOINT library_last_editor_backfill";
    case "ROLLBACK":
      return "ROLLBACK TO SAVEPOINT library_last_editor_backfill";
    default:
      return query;
  }
};

const onlineConnection = (transaction: TestDatabaseTransaction) => {
  const run = async (query: string, params: readonly unknown[]) => {
    const statement = translateTransactionControl(query);
    const chunks: SQLChunk[] = [];
    for (const [index, segment] of statement.split(/\$(\d+)/gu).entries()) {
      chunks.push(
        index % 2 === 0
          ? sql.raw(segment)
          : sql`${params[Number(segment) - 1]}`,
      );
    }
    return (await transaction.execute(sql.join(chunks))).rows;
  };
  return {
    query: async (query: string, params: readonly unknown[] = []) =>
      await run(query, params),
    execute: async (query: string, params: readonly unknown[] = []) => {
      await run(query, params);
    },
    release: () => undefined,
  };
};

const withFixture = async (
  work: (transaction: TestDatabaseTransaction) => Promise<void>,
) => {
  const result = await Result.tryPromise({
    try: async () =>
      await database.transaction(async (transaction) => {
        await transaction.execute(sql`RESET ROLE`);
        await transaction.execute(
          sql`DELETE FROM database_backfill_states WHERE name LIKE 'library-last-editor-%'`,
        );
        await work(transaction);
        transaction.rollback();
      }),
    catch: (error) => error,
  });
  if (result.isErr() && !(result.error instanceof TransactionRollbackError)) {
    throw result.error;
  }
};

const backfills = () =>
  createLibraryLastEditorBackfills({
    readVerdict: async () => NORMAL,
    sleep: async () => {},
    log: () => undefined,
    batchSize: 2,
  });

const runAll = async (transaction: TestDatabaseTransaction) => {
  const connection = onlineConnection(transaction);
  for (const backfill of backfills()) {
    expect((await backfill.repair(connection)).type).toBe("complete");
    expect((await backfill.readCompletion(connection)).type).toBe("complete");
  }
};

/** Forget the finished passes, so the next run walks the tables again. */
const forgetFinishedPasses = async (transaction: TestDatabaseTransaction) => {
  await transaction.execute(
    sql`DELETE FROM database_backfill_states WHERE name LIKE 'library-last-editor-%'`,
  );
};

const insertErasedUser = async (transaction: TestDatabaseTransaction) => {
  const id = `erased-${newId()}`;
  await transaction.execute(sql`
    INSERT INTO "user" (id, name, email, email_verified, deleted_at)
    VALUES (${id}, 'Deleted account', ${`${id}@deleted.invalid`}, false, now())`);
  return id;
};

type Item = { id: string; createdAt: string; updatedAt: string };

const newId = () => Bun.randomUUIDv7();

const insertTemplate = async (
  transaction: TestDatabaseTransaction,
  {
    id,
    createdAt,
    updatedAt,
    updatedBy = null,
  }: Item & { updatedBy?: string | null },
) => {
  await transaction.execute(sql`
    INSERT INTO templates (id, organization_id, name, file_name, s3_key, size_bytes, created_by, updated_by, created_at, updated_at)
    VALUES (${id}, ${ids.orgA}, 'Template', 'template.docx', ${`${ids.orgA}/templates/${id}`}, 1, ${ids.userA1}, ${updatedBy}, ${createdAt}, ${updatedAt})`);
};

const insertEvent = async (
  transaction: TestDatabaseTransaction,
  {
    resourceType,
    resourceId,
    userId,
    at,
    action = "update",
    performerType = "user",
    changes = null,
  }: {
    resourceType: string;
    resourceId: string;
    userId: string;
    at: string;
    action?: string;
    performerType?: string;
    changes?: string | null;
  },
) => {
  await transaction.execute(sql`
    INSERT INTO audit_logs (id, organization_id, user_id, action, resource_type, resource_id, performer_type, changes, created_at)
    VALUES (${newId()}, ${ids.orgA}, ${userId}, ${action}, ${resourceType}, ${resourceId}, ${performerType}, ${changes}::text::jsonb, ${at})`);
};

const field = (row: unknown, key: string): unknown =>
  isRecord(row) ? row[key] : panic("Expected a row object");

const textField = (row: unknown, key: string): string => {
  const value = field(row, key);
  return typeof value === "string" ? value : panic(`Expected text ${key}`);
};

const editorsOf = async (
  transaction: TestDatabaseTransaction,
  table: string,
  itemIds: readonly string[],
) => {
  const { rows } = await transaction.execute(
    sql`SELECT id::text AS id, updated_by AS "updatedBy", xmin::text AS xmin FROM ${sql.identifier(table)} WHERE id = ANY(string_to_array(${itemIds.join(",")}, ',')::uuid[])`,
  );
  return Object.fromEntries(
    rows.map((row) => {
      const updatedBy = field(row, "updatedBy");
      return [
        textField(row, "id"),
        {
          updatedBy: updatedBy === null ? null : textField(row, "updatedBy"),
          xmin: textField(row, "xmin"),
        },
      ];
    }),
  );
};

/** The time one statement reads, as text at full precision. */
const timeOf = async (transaction: TestDatabaseTransaction, query: SQL) =>
  textField((await transaction.execute(query)).rows.at(0), "at");

test("a template takes the editor its history names, its creator if never edited, else no one", async () => {
  await withFixture(async (transaction) => {
    const neverEdited = newId();
    const audited = newId();
    const staleEvent = newId();
    const unaudited = newId();
    const serviceEvent = newId();
    const recorded = newId();
    const createdOnly = newId();
    const lateEvent = newId();
    const afterWindow = newId();
    await insertTemplate(transaction, {
      id: neverEdited,
      createdAt: CREATED,
      updatedAt: CREATED,
    });
    await insertTemplate(transaction, {
      id: audited,
      createdAt: CREATED,
      updatedAt: EDITED,
    });
    await insertEvent(transaction, {
      resourceType: "template",
      resourceId: audited,
      userId: ids.userA2,
      at: EDIT_EVENT,
    });
    await insertTemplate(transaction, {
      id: staleEvent,
      createdAt: CREATED,
      updatedAt: EDITED,
    });
    await insertEvent(transaction, {
      resourceType: "template",
      resourceId: staleEvent,
      userId: ids.userA2,
      at: STALE_EVENT,
    });
    await insertTemplate(transaction, {
      id: unaudited,
      createdAt: CREATED,
      updatedAt: EDITED,
    });
    await insertTemplate(transaction, {
      id: serviceEvent,
      createdAt: CREATED,
      updatedAt: EDITED,
    });
    await insertEvent(transaction, {
      resourceType: "template",
      resourceId: serviceEvent,
      userId: ids.userA2,
      at: EDIT_EVENT,
      performerType: "service",
    });
    // An editor already recorded stays, whatever history says.
    await insertTemplate(transaction, {
      id: recorded,
      createdAt: CREATED,
      updatedAt: EDITED,
      updatedBy: ids.userA1,
    });
    await insertEvent(transaction, {
      resourceType: "template",
      resourceId: recorded,
      userId: ids.userA2,
      at: EDIT_EVENT,
    });
    // A matching event outranks the creator column.
    await insertTemplate(transaction, {
      id: createdOnly,
      createdAt: CREATED,
      updatedAt: CREATED,
    });
    await insertEvent(transaction, {
      resourceType: "template",
      resourceId: createdOnly,
      userId: ids.userA2,
      at: CREATED,
      action: "create",
    });
    // The request recorded its event after the write, inside the window.
    await insertTemplate(transaction, {
      id: lateEvent,
      createdAt: CREATED,
      updatedAt: EDITED,
    });
    await insertEvent(transaction, {
      resourceType: "template",
      resourceId: lateEvent,
      userId: ids.userA2,
      at: LATE_EVENT,
    });
    // An event past the window describes a change `updated_at` did not take.
    await insertTemplate(transaction, {
      id: afterWindow,
      createdAt: CREATED,
      updatedAt: EDITED,
    });
    await insertEvent(transaction, {
      resourceType: "template",
      resourceId: afterWindow,
      userId: ids.userA2,
      at: AFTER_WINDOW_EVENT,
    });

    const all = [
      neverEdited,
      audited,
      staleEvent,
      unaudited,
      serviceEvent,
      recorded,
      createdOnly,
      lateEvent,
      afterWindow,
    ];
    await runAll(transaction);
    const first = await editorsOf(transaction, "templates", all);
    expect(
      Object.fromEntries(all.map((id) => [id, first[id]?.updatedBy])),
    ).toEqual({
      [neverEdited]: ids.userA1,
      [audited]: ids.userA2,
      [staleEvent]: null,
      [unaudited]: null,
      [serviceEvent]: null,
      [recorded]: ids.userA1,
      [createdOnly]: ids.userA2,
      [lateEvent]: ids.userA2,
      [afterWindow]: null,
    });

    // A second pass finds nothing pending and writes no row.
    await forgetFinishedPasses(transaction);
    await runAll(transaction);
    expect(await editorsOf(transaction, "templates", all)).toEqual(first);
  });
});

test("a playbook has only history, and a seeded starter skill names no one", async () => {
  await withFixture(async (transaction) => {
    const auditedPlaybook = newId();
    const unauditedPlaybook = newId();
    for (const id of [auditedPlaybook, unauditedPlaybook]) {
      await transaction.execute(sql`
        INSERT INTO playbook_definitions (id, organization_id, name, positions, created_at, updated_at)
        VALUES (${id}, ${ids.orgA}, 'Playbook', '{"version":3,"items":[]}'::jsonb, ${CREATED}, ${CREATED})`);
    }
    await insertEvent(transaction, {
      resourceType: "playbook",
      resourceId: auditedPlaybook,
      userId: ids.userA2,
      at: CREATED,
      action: "create",
    });

    const starter = newId();
    const authored = newId();
    for (const [id, origin, slug] of [
      [starter, "default", "starter-fixture"],
      [authored, "authored", "authored-fixture"],
    ] as const) {
      await transaction.execute(sql`
        INSERT INTO agent_skills (id, organization_id, user_id, scope, origin, slug, name, description, content_hash, body, created_at, updated_at)
        VALUES (${id}, ${ids.orgA}, ${ids.userA1}, 'private', ${origin}, ${slug}, 'Fixture', 'Fixture', repeat('a', 64), 'Fixture', ${CREATED}, ${CREATED})`);
    }
    // Seeding a starter skill records its creation in the member's name.
    await insertEvent(transaction, {
      resourceType: "agent_skill",
      resourceId: starter,
      userId: ids.userA1,
      at: CREATED,
      action: "create",
    });

    await runAll(transaction);
    const playbooks = await editorsOf(transaction, "playbook_definitions", [
      auditedPlaybook,
      unauditedPlaybook,
    ]);
    expect(playbooks[auditedPlaybook]?.updatedBy).toBe(ids.userA2);
    expect(playbooks[unauditedPlaybook]?.updatedBy).toBeNull();
    const skills = await editorsOf(transaction, "agent_skills", [
      starter,
      authored,
    ]);
    expect(skills[starter]?.updatedBy).toBeNull();
    expect(skills[authored]?.updatedBy).toBe(ids.userA1);
  });
});

test("a clause and a style set never edited take their creator", async () => {
  await withFixture(async (transaction) => {
    const clause = newId();
    const styleSet = newId();
    await transaction.execute(sql`
      INSERT INTO clauses (id, organization_id, title, body, created_by, created_at, updated_at)
      VALUES (${clause}, ${ids.orgA}, 'Clause', '{"type":"doc","content":[]}'::jsonb, ${ids.userA2}, ${CREATED}, ${CREATED})`);
    await transaction.execute(sql`
      INSERT INTO style_sets (id, organization_id, name, file_name, s3_key, size_bytes, created_by, created_at, updated_at)
      VALUES (${styleSet}, ${ids.orgA}, 'House style', 'house.dotx', ${`${ids.orgA}/style-sets/${styleSet}`}, 1, ${ids.userA2}, ${CREATED}, ${CREATED})`);

    await runAll(transaction);
    expect(
      (await editorsOf(transaction, "clauses", [clause]))[clause]?.updatedBy,
    ).toBe(ids.userA2);
    expect(
      (await editorsOf(transaction, "style_sets", [styleSet]))[styleSet]
        ?.updatedBy,
    ).toBe(ids.userA2);
  });
});

test("an erased account is never named", async () => {
  await withFixture(async (transaction) => {
    const erased = await insertErasedUser(transaction);
    const createdByErased = newId();
    const editedByErased = newId();
    await transaction.execute(sql`
      INSERT INTO templates (id, organization_id, name, file_name, s3_key, size_bytes, created_by, created_at, updated_at)
      VALUES (${createdByErased}, ${ids.orgA}, 'Template', 'template.docx', ${`${ids.orgA}/templates/${createdByErased}`}, 1, ${erased}, ${CREATED}, ${CREATED})`);
    await insertTemplate(transaction, {
      id: editedByErased,
      createdAt: CREATED,
      updatedAt: EDITED,
    });
    await insertEvent(transaction, {
      resourceType: "template",
      resourceId: editedByErased,
      userId: erased,
      at: EDIT_EVENT,
    });

    await runAll(transaction);
    const editors = await editorsOf(transaction, "templates", [
      createdByErased,
      editedByErased,
    ]);
    expect(editors[createdByErased]?.updatedBy).toBeNull();
    expect(editors[editedByErased]?.updatedBy).toBeNull();
  });
});

test("a finished pass stays finished when later items lack an editor", async () => {
  await withFixture(async (transaction) => {
    const connection = onlineConnection(transaction);
    await runAll(transaction);
    // Stored after the pass without an editor, though history could name one.
    const later = newId();
    await insertTemplate(transaction, {
      id: later,
      createdAt: CREATED,
      updatedAt: CREATED,
    });
    for (const backfill of backfills()) {
      expect((await backfill.readCompletion(connection)).type).toBe("complete");
      expect((await backfill.repair(connection)).type).toBe("complete");
    }
    expect(
      (await editorsOf(transaction, "templates", [later]))[later]?.updatedBy,
    ).toBeNull();
  });
});

test("a repair seen complete stays complete when a starter skill is seeded", async () => {
  await withFixture(async (transaction) => {
    const connection = onlineConnection(transaction);
    // Settle the fixture's own items, then forget it: the database owes
    // nothing, the phase reads it complete and records that in place of a
    // pass.
    await runAll(transaction);
    await forgetFinishedPasses(transaction);
    for (const backfill of backfills()) {
      expect((await backfill.readCompletion(connection)).type).toBe("complete");
      await backfill.recordComplete(connection);
    }
    const observed = await transaction.execute(
      sql`SELECT name FROM database_backfill_states WHERE name LIKE 'library-last-editor-%-observed'`,
    );
    expect(observed.rows).toHaveLength(5);
    // A starter skill seeded now names no one, nor does the member's change
    // of its setting right after.
    const starter = newId();
    await transaction.execute(sql`
      INSERT INTO agent_skills (id, organization_id, user_id, scope, origin, slug, name, description, content_hash, body)
      VALUES (${starter}, ${ids.orgA}, ${ids.userA1}, 'private', 'default', 'starter-fixture', 'Fixture', 'Fixture', repeat('a', 64), 'Fixture')`);
    const seeded = await timeOf(
      transaction,
      sql`SELECT created_at::text AS at FROM agent_skills WHERE id = ${starter}`,
    );
    for (const [action, changes] of [
      ["create", null],
      ["update", SETTING_CHANGE],
    ] as const) {
      await insertEvent(transaction, {
        resourceType: "agent_skill",
        resourceId: starter,
        userId: ids.userA1,
        at: seeded,
        action,
        changes,
      });
    }
    for (const backfill of backfills()) {
      expect((await backfill.readCompletion(connection)).type).toBe("complete");
    }
    expect(
      (await editorsOf(transaction, "agent_skills", [starter]))[starter]
        ?.updatedBy,
    ).toBeNull();
  });
});

test("an audited edit a writer leaves unstamped after the pass is owed and filled", async () => {
  await withFixture(async (transaction) => {
    const connection = onlineConnection(transaction);
    await runAll(transaction);
    // The previous release edits an older template during the rollout: it
    // moves `updated_at` and records the event, but writes no editor.
    const edited = newId();
    await insertTemplate(transaction, {
      id: edited,
      createdAt: CREATED,
      updatedAt: CREATED,
    });
    await transaction.execute(
      sql`UPDATE templates SET updated_at = now() WHERE id = ${edited}`,
    );
    const changed = await timeOf(
      transaction,
      sql`SELECT updated_at::text AS at FROM templates WHERE id = ${edited}`,
    );
    await insertEvent(transaction, {
      resourceType: "template",
      resourceId: edited,
      userId: ids.userA2,
      at: changed,
    });
    const [templates] = backfills();
    expect((await templates?.readCompletion(connection))?.type).toBe("pending");
    expect((await templates?.repair(connection))?.type).toBe("complete");
    expect((await templates?.readCompletion(connection))?.type).toBe(
      "complete",
    );
    expect(
      (await editorsOf(transaction, "templates", [edited]))[edited]?.updatedBy,
    ).toBe(ids.userA2);
  });
});

test("an edit whose transaction commits after the repair is seen complete is still owed", async () => {
  await withFixture(async (transaction) => {
    const connection = onlineConnection(transaction);
    await runAll(transaction);
    // A slow writer stamped its edit and event ten minutes before the
    // watermark, and its rows show only now.
    const edited = newId();
    await insertTemplate(transaction, {
      id: edited,
      createdAt: CREATED,
      updatedAt: CREATED,
    });
    await transaction.execute(
      sql`UPDATE templates SET updated_at = now() - interval '10 minutes' WHERE id = ${edited}`,
    );
    const changed = await timeOf(
      transaction,
      sql`SELECT updated_at::text AS at FROM templates WHERE id = ${edited}`,
    );
    await insertEvent(transaction, {
      resourceType: "template",
      resourceId: edited,
      userId: ids.userA2,
      at: changed,
    });
    const [templates] = backfills();
    expect((await templates?.readCompletion(connection))?.type).toBe("pending");
    expect((await templates?.repair(connection))?.type).toBe("complete");
    expect(
      (await editorsOf(transaction, "templates", [edited]))[edited]?.updatedBy,
    ).toBe(ids.userA2);
  });
});

test("an edit behind a resumed pass's cursor stays owed from the first run's start", async () => {
  await withFixture(async (transaction) => {
    const connection = onlineConnection(transaction);
    await runAll(transaction);
    // The previous release edits a template two hours ago, without an
    // editor, while a pass opened an hour before had already walked past it.
    const edited = newId();
    await insertTemplate(transaction, {
      id: edited,
      createdAt: CREATED,
      updatedAt: CREATED,
    });
    await transaction.execute(
      sql`UPDATE templates SET updated_at = now() - interval '2 hours' WHERE id = ${edited}`,
    );
    const changed = await timeOf(
      transaction,
      sql`SELECT updated_at::text AS at FROM templates WHERE id = ${edited}`,
    );
    await insertEvent(transaction, {
      resourceType: "template",
      resourceId: edited,
      userId: ids.userA2,
      at: changed,
    });
    const passedOver = newId();
    await transaction.execute(sql`
      UPDATE database_backfill_states SET updated_at = now() - interval '5 hours'
       WHERE name = 'library-last-editor-templates-observed'`);
    await transaction.execute(sql`
      INSERT INTO database_backfill_states (name, cursor, batch, updated_at)
      SELECT pass.name, pass.cursor, observed.batch, now() - interval '3 hours'
        FROM database_backfill_states AS observed,
             (VALUES ('library-last-editor-templates-pass', NULL::text),
                     ('library-last-editor-templates', ${passedOver}::text)) AS pass (name, cursor)
       WHERE observed.name = 'library-last-editor-templates-observed'
      ON CONFLICT (name) DO UPDATE
        SET cursor = excluded.cursor, updated_at = excluded.updated_at`);
    // The resumed pass walks on from its cursor and ends there.
    const [templates] = backfills();
    expect((await templates?.repair(connection))?.type).toBe("complete");
    expect(
      (await editorsOf(transaction, "templates", [edited]))[edited]?.updatedBy,
    ).toBeNull();
    // The edit came after the first run's start, so it is still owed, and
    // the next pass fills it.
    expect((await templates?.readCompletion(connection))?.type).toBe("pending");
    expect((await templates?.repair(connection))?.type).toBe("complete");
    expect(
      (await editorsOf(transaction, "templates", [edited]))[edited]?.updatedBy,
    ).toBe(ids.userA2);
  });
});

test("an unfinished pass reads incomplete while items history names lack an editor", async () => {
  await withFixture(async (transaction) => {
    const connection = onlineConnection(transaction);
    await insertTemplate(transaction, {
      id: newId(),
      createdAt: CREATED,
      updatedAt: CREATED,
    });
    const [templates] = backfills();
    expect((await templates?.readCompletion(connection))?.type).toBe(
      "incomplete",
    );
  });
});
