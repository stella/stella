import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { rejectionOf } from "@stll/test-kit";

import { user } from "@/api/db/auth-schema";
import { entities } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { changedRows } from "@/api/tests/helpers/changed-rows";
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

const rename = async (
  name: string,
  ids: (typeof entities.$inferSelect)["id"][],
) =>
  await fixture.testDb
    .update(entities)
    .set({ name, updatedAt: new Date("2026-03-04T00:00:00.000Z") })
    .where(inArray(entities.id, ids));

test("names every inserted, updated and deleted row, with only the columns that differ", async () => {
  const { ids, testDb } = fixture;
  const added = createSafeId<"entity">();
  const inserted = await changedRows(testDb, {
    act: async () => {
      await testDb.insert(entities).values({
        id: added,
        workspaceId: ids.wsA1,
        kind: "folder",
        name: "Podání",
      });
      return "answer";
    },
  });
  expect(inserted).toEqual({
    result: "answer",
    changes: {
      entities: [
        {
          type: "inserted",
          row: expect.objectContaining({ id: added, workspace_id: ids.wsA1 }),
        },
      ],
    },
  });

  const { changes: updated } = await changedRows(testDb, {
    neighbors: [ids.wsA2],
    act: async () => await rename("Žaloba", [added]),
  });
  expect(updated).toEqual({
    entities: [
      {
        type: "updated",
        key: { id: added },
        from: { name: "Podání", updated_at: expect.any(String) },
        to: { name: "Žaloba", updated_at: expect.any(String) },
      },
    ],
  });

  const { changes: deleted } = await changedRows(testDb, {
    neighbors: [ids.wsA2],
    act: async () =>
      await testDb.delete(entities).where(eq(entities.id, added)),
  });
  expect(deleted).toEqual({
    entities: [
      { type: "deleted", row: expect.objectContaining({ name: "Žaloba" }) },
    ],
  });
});

test("answers nothing for an action that rolled back", async () => {
  const { ids, testDb } = fixture;
  const { changes } = await changedRows(testDb, {
    act: async () =>
      await rejectionOf(
        testDb.transaction(async (tx) => {
          await tx.delete(entities).where(eq(entities.id, ids.entityA1));
          tx.rollback();
        }),
      ),
  });
  expect(changes).toEqual({});
});

test("fails when the write reaches a neighbor's row", async () => {
  const { ids, testDb } = fixture;
  expect(
    await rejectionOf(
      changedRows(testDb, {
        neighbors: [ids.wsA2],
        act: async () =>
          await rename("Reached too far", [ids.entityA1, ids.entityA2]),
      }),
    ),
  ).toMatchObject({
    message: expect.stringContaining("changed a neighbor's row in entities"),
  });
});

test("fails when no neighbor holds a row a wider write could have reached", async () => {
  const { ids, testDb } = fixture;
  // No row holds this ID, in the table this write updates or anywhere.
  const stranger = createSafeId<"workspace">();
  expect(
    await rejectionOf(
      changedRows(testDb, {
        neighbors: [stranger],
        act: async () => await rename("Alone", [ids.entityA1]),
      }),
    ),
  ).toMatchObject({
    message: expect.stringContaining("where no neighbor holds one"),
  });
  expect(
    await rejectionOf(
      changedRows(testDb, {
        act: async () =>
          await testDb
            .update(user)
            .set({ name: "Alone" })
            .where(eq(user.id, ids.userA1)),
      }),
    ),
  ).toMatchObject({
    message: expect.stringContaining("where no neighbor holds one"),
  });
});
