/**
 * The last-editor backfill names only the editor history supports: the
 * person behind an audit event that matches the item's `updated_at`, else the
 * creator of an item never changed since it was created, else no one, and
 * never an erased account. It writes nothing else, keeps an editor already
 * recorded, a second pass changes nothing, and a finished pass stays finished.
 * Only items stored before the migration owe a pass, so a database that held
 * none reads complete for good.
 */

import { Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql, type SQLChunk, TransactionRollbackError } from "drizzle-orm";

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
import {
  createLibraryLastEditorBackfills,
  LIBRARY_LAST_EDITOR_MIGRATION,
} from "./library-last-editor-backfill";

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
/** When the migration that added `updated_by` ran, after every item above. */
const MIGRATED = "2026-05-01T00:00:00.000Z";
/** A starter skill stella seeded once the column existed. */
const SEEDED = "2026-06-01T10:00:00.000Z";
const SEEDED_TOGGLE = "2026-06-01T10:00:20.000Z";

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
        // The test database is pushed, not migrated: record the migration in
        // a ledger as the migrate run does.
        await transaction.execute(sql`CREATE SCHEMA IF NOT EXISTS drizzle`);
        await transaction.execute(sql`
          CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (
            id serial PRIMARY KEY, hash text NOT NULL, created_at bigint,
            name text, applied_at timestamptz DEFAULT now())`);
        await transaction.execute(sql`
          DELETE FROM drizzle.__drizzle_migrations
           WHERE name = ${LIBRARY_LAST_EDITOR_MIGRATION}`);
        await transaction.execute(sql`
          INSERT INTO drizzle.__drizzle_migrations (hash, name, applied_at)
          VALUES ('fixture', ${LIBRARY_LAST_EDITOR_MIGRATION}, ${MIGRATED})`);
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
  }: {
    resourceType: string;
    resourceId: string;
    userId: string;
    at: string;
    action?: string;
    performerType?: string;
  },
) => {
  await transaction.execute(sql`
    INSERT INTO audit_logs (id, organization_id, user_id, action, resource_type, resource_id, performer_type, created_at)
    VALUES (${newId()}, ${ids.orgA}, ${userId}, ${action}, ${resourceType}, ${resourceId}, ${performerType}, ${at})`);
};

const editorsOf = async (
  transaction: TestDatabaseTransaction,
  table: string,
  itemIds: readonly string[],
) => {
  const rows = (
    await transaction.execute(
      sql`SELECT id::text AS id, updated_by AS "updatedBy", xmin::text AS xmin FROM ${sql.identifier(table)} WHERE id = ANY(string_to_array(${itemIds.join(",")}, ',')::uuid[])`,
    )
  ).rows as { id: string; updatedBy: string | null; xmin: string }[];
  return Object.fromEntries(rows.map((row) => [row.id, row]));
};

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

test("a database with no item older than the column never owes a pass", async () => {
  await withFixture(async (transaction) => {
    const connection = onlineConnection(transaction);
    // The phase reads complete and runs no pass, so none is ever recorded.
    for (const backfill of backfills()) {
      expect((await backfill.readCompletion(connection)).type).toBe("complete");
    }
    // A starter skill seeded later names no one, and the member's change of
    // a setting soon after leaves an event in the window of its seeding.
    const starter = newId();
    await transaction.execute(sql`
      INSERT INTO agent_skills (id, organization_id, user_id, scope, origin, slug, name, description, content_hash, body, created_at, updated_at)
      VALUES (${starter}, ${ids.orgA}, ${ids.userA1}, 'private', 'default', 'starter-fixture', 'Fixture', 'Fixture', repeat('a', 64), 'Fixture', ${SEEDED}, ${SEEDED})`);
    for (const [action, at] of [
      ["create", SEEDED],
      ["update", SEEDED_TOGGLE],
    ] as const) {
      await insertEvent(transaction, {
        resourceType: "agent_skill",
        resourceId: starter,
        userId: ids.userA1,
        at,
        action,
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

test("an unfinished pass reads incomplete while items lack an editor", async () => {
  await withFixture(async (transaction) => {
    const connection = onlineConnection(transaction);
    await insertTemplate(transaction, {
      id: newId(),
      createdAt: CREATED,
      updatedAt: EDITED,
    });
    const [templates] = backfills();
    expect((await templates?.readCompletion(connection))?.type).toBe(
      "incomplete",
    );
  });
});
