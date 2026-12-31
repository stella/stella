import { panic } from "better-result";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { readFileSync } from "node:fs";
import { Doc, encodeStateAsUpdate } from "yjs";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sha256Hex } from "@stll/sha256/node";
import { dbClock } from "@stll/test-kit/db";
import { createTestState } from "@stll/test-state";

import { member } from "@/api/db/auth-schema";
import {
  auditLogs,
  bufferObjectCleanupIntents,
  folioCollabRooms,
  folioCollabRoomTokens,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { envBase } from "@/api/env-base";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { releaseObjectCleanupIntentsForLifecycle } from "@/api/lib/buffer-intent-reconciliation";
import { createFileKey } from "@/api/lib/file-key";
import {
  authorizeFolioCollabRoom,
  FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE,
  issueFolioCollabToken,
  loadFolioCollabSnapshot,
  storeFolioCollabSnapshot,
} from "@/api/lib/folio-collab-rooms";
import { resolveFolioCollabServiceRoom } from "@/api/lib/folio-collab-service-room";
import { createRootScopedDb } from "@/api/lib/root-scoped-db";
import { readS3ObjectIfPresent } from "@/api/lib/s3";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  applicationRoleDatabase,
  interruptedScopedDb,
  testTransaction,
} from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const testState = createTestState({
  file: import.meta.path,
  config: envBase,
});
const featureState = testState.forConfig(env);

const GENERATION = 3;

let database: TestDatabase;
let ids: TestIds;
let roomId: SafeId<"folioCollabRoom">;
let fake: FakeS3;

// timeout: migrates and seeds the shared test database on a first run.
testState.beforeAll(async () => {
  database = await getTestDb();
}, 120_000);

beforeEach(async () => {
  featureState.setConfig("FEATURE_FILE_USAGE_LIMITS", false);
  fake = startFakeS3();
  // Organizations and people of its own for every test.
  ids = createTestIds();
  await setupRlsTestData(database, ids);
  roomId = createSafeId<"folioCollabRoom">();
  await database.insert(folioCollabRooms).values({
    id: roomId,
    workspaceId: ids.wsA1,
    entityId: ids.entityA1,
    propertyId: ids.filePropertyA1,
    baseVersionId: ids.entityVersionA1,
    sourceVersionId: ids.entityVersionA1,
    fileName: "contract.docx",
    generation: GENERATION,
    seedState: "claimed",
    seedClaimedAt: dbClock.now(),
    seedClaimedBy: ids.userA1,
    docxCheckpointFileId: createSafeId<"userFile">(),
    yjsSnapshotFileId: createSafeId<"userFile">(),
  });
});

afterEach(() => {
  fake.stop();
});

afterAll(releaseTestDb);

/** A token for the room, issued to member A1 as joining it does. */
const issueToken = async (canEdit = true) =>
  await database.transaction(
    async (tx) =>
      await issueFolioCollabToken({
        sourceSessionId: null,
        readSessionAuthority: async () =>
          panic("A member's token does not depend on a dedicated session"),
        generation: GENERATION,
        permissions: { canEdit },
        roomId,
        tx: testTransaction(tx),
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      }),
  );

const authorize = async (token: string, room = roomId) =>
  await authorizeFolioCollabRoom({
    createScopedDb: (options) =>
      createRootScopedDb(options, applicationRoleDatabase(database)),
    db: asTestRaw<
      NonNullable<Parameters<typeof authorizeFolioCollabRoom>[0]["db"]>
    >(database),
    readSessionAuthority: async () =>
      panic("A member's token does not depend on a dedicated session"),
    roomId: room,
    token,
  });

const resolveRoom = async (room: SafeId<"folioCollabRoom">) =>
  await resolveFolioCollabServiceRoom(
    room,
    asTestRaw<NonNullable<Parameters<typeof resolveFolioCollabServiceRoom>[1]>>(
      database,
    ),
  );

/** The room as the collaboration service reaches it. */
const serviceRoom = async () => (await resolveRoom(roomId)).unwrap();

test("a token opens its room in its own matter only, in the member's name", async () => {
  const { token } = await issueToken();

  const authorized = await authorize(token);

  expect(authorized).toMatchObject({
    status: "authorized",
    value: {
      canEdit: true,
      entityId: ids.entityA1,
      fileName: "contract.docx",
      generation: GENERATION,
      organizationId: ids.orgA,
      propertyId: ids.filePropertyA1,
      roomId,
      userId: ids.userA1,
      userName: "User A1",
      workspaceId: ids.wsA1,
    },
  });
  if (authorized.status !== "authorized") {
    throw new TypeError("The token opens its room");
  }
  // The member is on two more matters, which this token does not reach.
  const reachable = await authorized.value.scopedDb(
    async (tx) => await tx.select({ id: workspaces.id }).from(workspaces),
  );
  expect(reachable).toEqual([{ id: ids.wsA1 }]);

  expect(await authorize(`${token}x`)).toEqual({ status: "missing" });
  expect(await authorize(token, createSafeId<"folioCollabRoom">())).toEqual({
    status: "missing",
  });
});

test.each([
  {
    after: "its hour is over",
    status: "token-expired",
    change: async () =>
      await database
        .update(folioCollabRoomTokens)
        .set({ expiresAt: dbClock.fromNow(-1000) })
        .where(eq(folioCollabRoomTokens.roomId, roomId)),
  },
  {
    after: "the room starts over",
    status: "generation-conflict",
    change: async () =>
      await database
        .update(folioCollabRooms)
        .set({ generation: GENERATION + 1 })
        .where(eq(folioCollabRooms.id, roomId)),
  },
  {
    after: "the matter is archived",
    status: "workspace-access-revoked",
    change: async () =>
      await database
        .update(workspaces)
        .set({ status: "archived" })
        .where(eq(workspaces.id, ids.wsA1)),
  },
  {
    after: "the member is taken off the matter",
    status: "workspace-access-revoked",
    change: async () =>
      await database
        .delete(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, ids.wsA1),
            eq(workspaceMembers.userId, ids.userA1),
          ),
        ),
  },
  {
    after: "the member leaves the organization",
    status: "workspace-access-revoked",
    change: async () =>
      await database.delete(member).where(eq(member.id, ids.memberA1org)),
  },
] as const)(
  "a token no longer opens its room once $after",
  async ({ change, status }) => {
    const { token } = await issueToken();
    expect((await authorize(token)).status).toBe("authorized");

    await change();

    expect(await authorize(token)).toEqual({ status });
  },
);

test("a token edits only while both it and the member's present role allow it", async () => {
  const canEdit = async (token: string) => {
    const authorized = await authorize(token);
    return authorized.status === "authorized"
      ? authorized.value.canEdit
      : authorized.status;
  };
  const editing = await issueToken();
  const reading = await issueToken(false);
  expect(await canEdit(editing.token)).toBe(true);
  expect(await canEdit(reading.token)).toBe(false);

  await database
    .update(member)
    .set({ role: "intern" })
    .where(eq(member.id, ids.memberA1org));

  expect(await canEdit(editing.token)).toBe(false);
});

test("the service reaches a room only through its stored matter and organization", async () => {
  expect(await serviceRoom()).toMatchObject({
    organizationId: ids.orgA,
    roomId,
    workspaceId: ids.wsA1,
  });
  expect(await resolveRoom(createSafeId<"folioCollabRoom">())).toMatchObject({
    status: "error",
    error: { status: 404 },
  });
});

const snapshotOf = (text: string) => {
  const doc = new Doc();
  doc.getText("body").insert(0, text);
  const update = encodeStateAsUpdate(doc);
  doc.destroy();
  return update;
};

/** A room state an earlier release stored and this one cannot continue. */
const earlierSnapshot = (state: "clean" | "dirty") =>
  new Uint8Array(
    readFileSync(
      new URL(`files/fixtures/folio-core-0.58.5/${state}.yjs`, import.meta.url),
    ),
  );

/** Stores the room's next snapshot as the service does, and answers its file. */
const storeNext = async (snapshotBytes: Uint8Array) => {
  const { revision } = await storedRoom();
  const stored = await storeFolioCollabSnapshot({
    authority: { type: "collab-service" },
    expectedGeneration: GENERATION,
    expectedSnapshotRevision: revision,
    snapshotBytes,
    value: await serviceRoom(),
  });
  expect(stored).toMatchObject({
    status: "ok",
    value: {
      status: "stored",
      snapshotRevision: revision + 1,
      sizeBytes: snapshotBytes.byteLength,
    },
  });
  return (await storedRoom()).key;
};

const fileKey = (fileId: string, mimeType: string) =>
  createFileKey({
    fileId,
    mimeType,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
  });

const storedRoom = async () => {
  const [room] = await database
    .select({
      generation: folioCollabRooms.generation,
      revision: folioCollabRooms.yjsSnapshotRevision,
      seedState: folioCollabRooms.seedState,
      snapshotFileId: folioCollabRooms.yjsSnapshotFileId,
    })
    .from(folioCollabRooms)
    .where(eq(folioCollabRooms.id, roomId));
  if (room === undefined) {
    return panic("The room is stored");
  }
  const { snapshotFileId, ...rest } = room;
  return {
    ...rest,
    key: fileKey(snapshotFileId, FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE),
  };
};

/** The files waiting to be cleaned up, and whether that is still ahead. */
const awaitingCleanUp = async () =>
  await database
    .select({
      key: bufferObjectCleanupIntents.objectKey,
      status: bufferObjectCleanupIntents.status,
      isAhead: sql<boolean>`${bufferObjectCleanupIntents.nextAttemptAt} > now()`,
    })
    .from(bufferObjectCleanupIntents)
    .where(eq(bufferObjectCleanupIntents.workspaceId, ids.wsA1));

const orphaned = (...keys: string[]) =>
  keys.map((key) => ({ key, status: "orphaned" as const, isAhead: true }));

const byKey = <T extends { key: string }>(rows: readonly T[]) =>
  rows.toSorted((a, b) => (a.key < b.key ? -1 : 1));

test("a stored snapshot is what the room loads next, and the one before it stays until clean-up", async () => {
  const first = await storeNext(snapshotOf("first draft"));
  expect(await awaitingCleanUp()).toEqual([]);

  const latest = snapshotOf("second draft");
  const second = await storeNext(latest);

  expect((await loadFolioCollabSnapshot(await serviceRoom())).unwrap()).toEqual(
    {
      rawSnapshotSha256Hex: sha256Hex(latest),
      snapshot: {
        generation: GENERATION,
        loadOutcome: "loaded",
        snapshotBase64: Buffer.from(latest).toBase64(),
        snapshotRevision: 2,
      },
    },
  );
  expect(await awaitingCleanUp()).toEqual(orphaned(first));
  expect([...fake.objects.keys()].toSorted()).toEqual(
    [first, second].map((key) => `${envBase.S3_BUCKET}/${key}`).toSorted(),
  );
  expect(fake.objects.get(`${envBase.S3_BUCKET}/${second}`)?.contentType).toBe(
    FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE,
  );
});

test("a snapshot whose file clean-up has claimed is never published", async () => {
  await storeNext(snapshotOf("first draft"));
  const before = await storedRoom();
  const room = await serviceRoom();

  const stored = await storeFolioCollabSnapshot({
    authority: { type: "collab-service" },
    expectedGeneration: GENERATION,
    expectedSnapshotRevision: 1,
    snapshotBytes: snapshotOf("second draft"),
    value: {
      ...room,
      // The file is reserved in the first transaction and published in the second.
      scopedDb: interruptedScopedDb(room.scopedDb, {
        nth: 2,
        between: async () =>
          await room.scopedDb(
            async (tx) =>
              await releaseObjectCleanupIntentsForLifecycle(tx, {
                type: "workspace",
                organizationId: ids.orgA,
                workspaceId: ids.wsA1,
              }),
          ),
      }),
    },
  });

  expect(stored).toMatchObject({
    status: "error",
    error: {
      cause: {
        message: "Object cleanup ownership was lost before publication",
      },
    },
  });
  expect(await storedRoom()).toEqual(before);
  expect([...fake.objects.keys()]).toEqual([
    `${envBase.S3_BUCKET}/${before.key}`,
  ]);
});

test("a refused upload leaves the room as it was and its file marked for clean-up", async () => {
  await storeNext(snapshotOf("first draft"));
  const before = await storedRoom();
  fake.failNext({ method: "PUT", code: "AccessDenied", status: 403 });

  const stored = await storeFolioCollabSnapshot({
    authority: { type: "collab-service" },
    expectedGeneration: GENERATION,
    expectedSnapshotRevision: 1,
    snapshotBytes: snapshotOf("second draft"),
    value: await serviceRoom(),
  });

  expect(stored).toMatchObject({
    status: "error",
    error: { message: "Collaborative snapshot could not be stored." },
  });
  expect(await storedRoom()).toEqual(before);
  const refusedKey = fake.requests.findLast(
    ({ method }) => method === "PUT",
  )?.key;
  expect(
    fake.requests.flatMap(({ key, method }) =>
      method === "DELETE" ? [key] : [],
    ),
  ).toEqual([refusedKey ?? panic("The upload was tried")]);
  // The answer does not prove the file is absent, so a later pass looks again.
  expect(await awaitingCleanUp()).toMatchObject([{ key: refusedKey }]);
  expect([...fake.objects.keys()]).toEqual([
    `${envBase.S3_BUCKET}/${before.key}`,
  ]);
});

test("an unreadable snapshot fails to load and does not start the room over", async () => {
  await storeNext(new Uint8Array());
  const before = await storedRoom();

  expect(await loadFolioCollabSnapshot(await serviceRoom())).toMatchObject({
    status: "error",
    error: { status: 500, cause: { code: "invalid_update" } },
  });

  expect(await storedRoom()).toEqual(before);
  expect(await awaitingCleanUp()).toEqual([]);
});

test("a snapshot replaced and cleaned up before it is read gives way to its successor", async () => {
  const first = await storeNext(snapshotOf("first draft"));
  const latest = snapshotOf("second draft");
  let replaced = false;

  const loaded = await loadFolioCollabSnapshot(
    await serviceRoom(),
    async (key, signal) => {
      if (!replaced) {
        replaced = true;
        await storeNext(latest);
        fake.objects.delete(`${envBase.S3_BUCKET}/${first}`);
      }
      return await readS3ObjectIfPresent(key, signal);
    },
  );

  expect(loaded.unwrap()?.snapshot).toEqual({
    generation: GENERATION,
    loadOutcome: "loaded",
    snapshotBase64: Buffer.from(latest).toBase64(),
    snapshotRevision: 2,
  });
});

/** The times the room was started over, as its history tells it. */
const restarts = async () =>
  await database
    .select({
      changes: auditLogs.changes,
      organizationId: auditLogs.organizationId,
      performerType: auditLogs.performerType,
      triggerType: auditLogs.triggerType,
      workspaceId: auditLogs.workspaceId,
    })
    .from(auditLogs)
    .where(eq(auditLogs.resourceId, roomId));

const RESTARTED = {
  generation: GENERATION + 1,
  loadOutcome: "rematerialize-from-docx",
  resetGeneration: GENERATION,
  snapshotBase64: null,
  snapshotRevision: 0,
} as const;

const restart = () =>
  ({
    changes: { generation: { old: GENERATION, new: GENERATION + 1 } },
    organizationId: ids.orgA,
    performerType: "service",
    triggerType: "system",
    workspaceId: ids.wsA1,
  }) as const;

test("a snapshot this release cannot continue starts the room over from its document", async () => {
  const snapshot = await storeNext(earlierSnapshot("clean"));
  const checkpointFileId = createSafeId<"userFile">();
  await database
    .update(folioCollabRooms)
    .set({
      docxCheckpointFileId: checkpointFileId,
      docxCheckpointUpdatedAt: dbClock.now(),
    })
    .where(eq(folioCollabRooms.id, roomId));

  const loaded = await loadFolioCollabSnapshot(await serviceRoom());

  expect(loaded.unwrap()?.snapshot).toEqual(RESTARTED);
  expect(await storedRoom()).toMatchObject({
    generation: GENERATION + 1,
    revision: 0,
    seedState: "empty",
  });
  expect(await restarts()).toEqual([restart()]);
  expect(byKey(await awaitingCleanUp())).toEqual(
    byKey(orphaned(snapshot, fileKey(checkpointFileId, DOCX_MIME_TYPE))),
  );
});

/** Loads the room while each of `writers` stores just before a restart begins. */
const loadAgainst = async (writers: readonly Uint8Array[]) => {
  const room = await serviceRoom();
  const keys: Awaited<ReturnType<typeof storeNext>>[] = [];
  let { scopedDb } = room;
  // Every attempt reads the room in one transaction and restarts it in the next.
  for (const [attempt, bytes] of writers.entries()) {
    scopedDb = interruptedScopedDb(scopedDb, {
      nth: 2 * (attempt + 1),
      between: async () => {
        keys.push(await storeNext(bytes));
      },
    });
  }
  const loaded = await loadFolioCollabSnapshot({ ...room, scopedDb });
  return { keys, loaded };
};

test("a snapshot stored while the room is about to start over is loaded instead", async () => {
  const first = await storeNext(earlierSnapshot("clean"));
  const latest = snapshotOf("second draft");

  const { keys, loaded } = await loadAgainst([latest]);

  expect(loaded.unwrap()?.snapshot).toEqual({
    generation: GENERATION,
    loadOutcome: "loaded",
    snapshotBase64: Buffer.from(latest).toBase64(),
    snapshotRevision: 2,
  });
  expect(keys).toHaveLength(1);
  expect(await restarts()).toEqual([]);
  expect(await awaitingCleanUp()).toEqual(orphaned(first));
});

test("two snapshots in a row that cannot be continued start the room over once", async () => {
  const first = await storeNext(earlierSnapshot("clean"));

  const { keys, loaded } = await loadAgainst([earlierSnapshot("dirty")]);

  expect(loaded.unwrap()?.snapshot).toEqual(RESTARTED);
  expect(await restarts()).toEqual([restart()]);
  expect(byKey(await awaitingCleanUp())).toEqual(
    byKey(orphaned(first, ...keys)),
  );
});

test("a room that keeps changing asks the caller to try again, which loads the latest snapshot", async () => {
  await storeNext(earlierSnapshot("clean"));
  const latest = snapshotOf("third draft");

  const { keys, loaded } = await loadAgainst([
    earlierSnapshot("dirty"),
    latest,
  ]);

  expect(loaded).toMatchObject({
    status: "error",
    error: {
      status: 503,
      code: "folio_collab_snapshot_recovery_conflict",
      retryable: true,
    },
  });
  expect(
    (await loadFolioCollabSnapshot(await serviceRoom())).unwrap()?.snapshot,
  ).toMatchObject({
    loadOutcome: "loaded",
    snapshotBase64: Buffer.from(latest).toBase64(),
  });
  expect(await restarts()).toEqual([]);
  expect(await storedRoom()).toEqual({
    generation: GENERATION,
    revision: 3,
    seedState: "claimed",
    key: keys.at(1) ?? panic("Two writers stored a snapshot"),
  });
});
