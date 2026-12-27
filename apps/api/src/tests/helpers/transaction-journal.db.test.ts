import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import { rejectionOf } from "@stll/test-kit";

import { entities, workspaces } from "@/api/db/schema";
import { actBeforeStatement } from "@/api/tests/helpers/act-before-statement";
import { changedRows } from "@/api/tests/helpers/changed-rows";
import { deletesFrom } from "@/api/tests/helpers/intercept-client";
import { createTransactionJournal } from "@/api/tests/helpers/transaction-journal";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;

// timeout: the first case boots the migrated schema.
beforeAll(async () => {
  fixture = await getRlsFixture();
}, 120_000);

afterAll(releaseRlsFixture);

test("tells writes, the commit and an effect in the order they happened", async () => {
  const { ids, testDb } = fixture;
  const journal = createTransactionJournal();
  const db = journal.watch(testDb);

  await db.select({ id: entities.id }).from(entities);
  await db.transaction(async (tx) => await tx.select().from(workspaces));
  await db.transaction(async (tx) => {
    await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.id, ids.wsA1))
      .for("update");
    await tx
      .update(entities)
      .set({ name: "Renamed" })
      .where(eq(entities.id, ids.entityA1));
    await tx.execute(
      sql`WITH gone AS (DELETE FROM ${entities} WHERE false RETURNING id)
        INSERT INTO workspaces SELECT * FROM workspaces WHERE false
        ON CONFLICT (id) DO UPDATE SET name = excluded.name`,
    );
  });
  journal.note("mail");

  expect(journal.history()).toEqual([
    "begin",
    "update entities",
    "delete entities",
    "insert workspaces",
    "commit",
    "mail",
  ]);
  expect(journal.lockOf("workspaces")).toBeLessThan(
    journal.find((entry) => entry.startsWith('update "entities"')),
  );
  expect(() => journal.lockOf("entities")).toThrow("No journal entry matches");
});

test("tells a rollback apart from a commit, in a savepoint too", async () => {
  const { ids, testDb } = fixture;
  const journal = createTransactionJournal();
  const db = journal.watch(testDb);
  const rename = sql`UPDATE ${entities} SET name = 'Undone' WHERE id = ${ids.entityA1}`;

  const { changes } = await changedRows(testDb, {
    act: async () => {
      await db.transaction(async (tx) => {
        await rejectionOf(
          tx.transaction(async (savepoint) => {
            await savepoint.execute(rename);
            savepoint.rollback();
          }),
        );
      });
      await rejectionOf(
        db.transaction(async (tx) => {
          await tx.execute(rename);
          tx.rollback();
        }),
      );
    },
  });

  expect(changes).toEqual({});
  expect(journal.history()).toEqual([
    "begin",
    "update entities",
    "rollback to savepoint",
    "commit",
    "begin",
    "update entities",
    "rollback",
  ]);
});

test("leaves out a write the database refused, a write only quoted, and one that waited for the commit", async () => {
  const { ids, testDb } = fixture;
  const journal = createTransactionJournal();
  const db = journal.watch(testDb);
  const outside: Promise<unknown>[] = [];

  await rejectionOf(db.execute(sql`DELETE FROM entities WHERE missing`));
  await db.transaction(async (tx) => {
    // Sent while the transaction is open, but not through it.
    outside.push(
      db
        .update(workspaces)
        .set({ name: "Outside" })
        .where(eq(workspaces.id, ids.wsA1))
        .execute(),
    );
    await tx.execute(sql`SELECT 'delete from entities'`);
    await tx
      .update(entities)
      .set({ name: "Inside" })
      .where(eq(entities.id, ids.entityA1));
  });
  await Promise.all(outside);

  expect(journal.history()).toEqual([
    "begin",
    "update entities",
    "commit",
    "update workspaces",
  ]);
});

test("names a lock by the table it locks, not by one read inside it", async () => {
  const { testDb } = fixture;
  const journal = createTransactionJournal();
  const db = journal.watch(testDb);

  await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(
      inArray(
        workspaces.id,
        db.select({ id: entities.workspaceId }).from(entities),
      ),
    )
    .for("update", { skipLocked: true });

  expect(journal.lockOf("workspaces")).toBe(0);
  expect(() => journal.lockOf("entities")).toThrow("No journal entry matches");
});

test("a rejection at a chosen statement fails it and undoes what came before", async () => {
  const { ids, testDb } = fixture;
  const cut = actBeforeStatement(testDb, {
    matches: deletesFrom(entities),
    act: async () => await Promise.reject(new TypeError("cut")),
  });

  const { changes, result } = await changedRows(testDb, {
    act: async () =>
      await rejectionOf(
        cut.database.transaction(async (tx) => {
          await tx
            .update(workspaces)
            .set({ name: "Undone" })
            .where(eq(workspaces.id, ids.wsA1));
          await tx.delete(entities).where(eq(entities.id, ids.entityA1));
        }),
      ),
  });

  expect(cut.acted()).toBe(true);
  expect(result).toMatchObject({ cause: { message: "cut" } });
  expect(changes).toEqual({});
});
