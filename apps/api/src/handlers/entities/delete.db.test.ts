import { Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { eq, inArray } from "drizzle-orm";
import type { SelectedFields } from "drizzle-orm/pg-core";

import { ENTITY_DELETE_MODE } from "@stll/api-contract/entity-delete";

import { organization, user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import { entities, workspaces } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import type { AuditEvent } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { deleteEntitiesHandler } from "./delete";
import type { DeleteEntitiesHandlerProps } from "./delete";

const SEEDED_AT = new Date("2026-10-01T12:00:00.000Z");

let db: TestDatabase;
const orgIds: SafeId<"organization">[] = [];
const userIds: SafeId<"user">[] = [];

// timeout: Boot the shared PGlite engine and complete schema before assertions.
beforeAll(
  async () => {
    db = await getTestDb();
  },
  { timeout: 30_000 },
);

afterEach(() => {
  mock.restore();
});

afterAll(async () => {
  if (orgIds.length > 0) {
    await deleteOrganizationsForTest(db, orgIds);
  }
  if (userIds.length > 0) {
    await db.delete(user).where(inArray(user.id, userIds));
  }
  await releaseTestDb();
});

/** Two empty folders in one matter: `suggested` and `other`. */
const seedFolders = async () => {
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  const workspaceId = createSafeId<"workspace">();
  const suggested = createSafeId<"entity">();
  const other = createSafeId<"entity">();
  await db.insert(organization).values({
    id: organizationId,
    name: "Folder deletion",
    slug: organizationId,
    createdAt: SEEDED_AT,
  });
  orgIds.push(organizationId);
  await db.insert(user).values({
    id: userId,
    name: "Folder deletion user",
    email: `${userId}@example.test`,
  });
  userIds.push(userId);
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Matter",
    reference: "M",
  });
  await db.insert(entities).values([
    { id: suggested, workspaceId, kind: "folder", name: "suggested" },
    { id: other, workspaceId, kind: "folder", name: "other" },
  ]);
  const safeDb = asTestRaw<SafeDb>(
    createSafeDb(db, [workspaceId], organizationId, userId),
  );
  const events: AuditEvent[] = [];
  return {
    events,
    other,
    safeDb,
    suggested,
    workspaceId,
    fileDocument: async (parentId: SafeId<"entity">) => {
      const id = createSafeId<"entity">();
      await db.insert(entities).values({
        id,
        workspaceId,
        kind: "document",
        name: "Late arrival.docx",
        parentId,
      });
      return id;
    },
    remaining: async () => {
      const rows = await db
        .select({ id: entities.id, parentId: entities.parentId })
        .from(entities)
        .where(eq(entities.workspaceId, workspaceId));
      return new Map(rows.map((row) => [row.id, row.parentId]));
    },
    remove: async (
      body: DeleteEntitiesHandlerProps["body"],
      runSafely: SafeDb = safeDb,
    ) =>
      await Result.gen(() =>
        deleteEntitiesHandler({
          body,
          enqueueCleanup: async () => undefined,
          flushSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
          organizationId,
          recordAuditEvent: async (_tx, event) => {
            events.push(...(Array.isArray(event) ? event : [event]));
          },
          safeDb: runSafely,
          workspaceId,
        }),
      ),
  };
};

describe("deleting folders only if they are empty", () => {
  test("a document filed after the suggestion keeps its folder and everything named with it", async () => {
    const matter = await seedFolders();
    const late = await matter.fileDocument(matter.suggested);

    const result = await matter.remove({
      entityIds: [matter.other, matter.suggested],
      mode: ENTITY_DELETE_MODE.onlyIfEmpty,
    });

    expect(Result.isError(result) && result.error).toMatchObject({
      code: "folder_not_empty",
      status: 409,
    });
    expect(await matter.remaining()).toEqual(
      new Map([
        [matter.suggested, null],
        [matter.other, null],
        [late, matter.suggested],
      ]),
    );
    expect(matter.events).toEqual([]);
  });

  test("a folder that is still empty is deleted and its neighbour stays", async () => {
    const matter = await seedFolders();
    const kept = await matter.fileDocument(matter.other);

    const result = await matter.remove({
      entityIds: [matter.suggested],
      mode: ENTITY_DELETE_MODE.onlyIfEmpty,
    });

    expect(Result.isOk(result)).toBe(true);
    expect(await matter.remaining()).toEqual(
      new Map([
        [matter.other, null],
        [kept, matter.other],
      ]),
    );
  });

  test("a folder goes when everything inside it is named too", async () => {
    const matter = await seedFolders();
    const inside = await matter.fileDocument(matter.suggested);

    const result = await matter.remove({
      entityIds: [matter.suggested, inside],
      mode: ENTITY_DELETE_MODE.onlyIfEmpty,
    });

    expect(Result.isOk(result)).toBe(true);
    expect([...(await matter.remaining()).keys()]).toEqual([matter.other]);
  });

  test("a document moved out before the locks are taken survives its former folder", async () => {
    const matter = await seedFolders();
    const moved = await matter.fileDocument(matter.suggested);
    // PGlite has one connection, so the move joins the deletion's transaction:
    // it is queued ahead of the matter status read, which follows the read of
    // the selection and precedes the entity locks.
    let moves = 0;
    let queuedMove: Promise<unknown> | undefined;
    const movingSafeDb: SafeDb = async (run) =>
      await matter.safeDb(async (tx) => {
        const select = tx.select.bind(tx);
        spyOn(tx, "select").mockImplementation(
          asTestRaw<typeof tx.select>((columns: SelectedFields = {}) => {
            if (Object.hasOwn(columns, "status") && moves === 0) {
              moves += 1;
              queuedMove = tx
                .update(entities)
                .set({ parentId: matter.other })
                .where(eq(entities.id, moved))
                .execute();
            }
            return select(columns);
          }),
        );
        return await run(tx);
      });

    const result = await matter.remove(
      { entityIds: [matter.suggested], mode: ENTITY_DELETE_MODE.onlyIfEmpty },
      movingSafeDb,
    );
    await queuedMove;

    expect(moves).toBe(1);
    expect(Result.isOk(result)).toBe(true);
    expect(await matter.remaining()).toEqual(
      new Map([
        [matter.other, null],
        [moved, matter.other],
      ]),
    );
    expect(matter.events.map((event) => event.resourceId)).toEqual([
      matter.suggested,
    ]);
  });

  test("without the mode a folder takes its contents along", async () => {
    const matter = await seedFolders();
    await matter.fileDocument(matter.suggested);

    const result = await matter.remove({ entityIds: [matter.suggested] });

    expect(Result.isOk(result)).toBe(true);
    expect([...(await matter.remaining()).keys()]).toEqual([matter.other]);
  });
});
