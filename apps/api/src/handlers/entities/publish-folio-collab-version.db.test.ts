/**
 * Publishing takes one checkpoint of a collaboration room and makes it the
 * next version of the document. The checkpoint is read and stored again before
 * the room is locked, so whatever happened to the room in that time has to be
 * noticed under the lock: members never get a version they did not ask for,
 * and a repeated request never adds a second one.
 */

import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { eq, sql } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { createDocx, createEmptyDocument } from "@stll/folio-core/server";
import { sha256Hex } from "@stll/sha256/node";
import { createTestClock, settledWithin } from "@stll/test-kit";

import { safeDbFromScoped } from "@/api/db/safe-db";
import {
  desktopEditSessions,
  entities,
  entityVersions,
  fields,
  fileComparisonUploads,
  folioCollabPublications,
  folioCollabRooms,
  notifications,
  pendingUploads,
  properties,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import type { CommentMentionIntent } from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { updateDocumentProperties } from "@/api/handlers/files/update-document-properties";
import { clearLinkedAgentWrite } from "@/api/handlers/sharepoint/sync/agent-write";
import { finalizeEntityVersion } from "@/api/handlers/uploads/entity-version";
import * as capture from "@/api/lib/analytics/capture";
import type { AuditEvent } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { reserveObjectCleanupIntent } from "@/api/lib/buffer-intent-reconciliation";
import { CALLER_AUTHORIZED } from "@/api/lib/entities/buffer-write-authority";
import { documentCommentMentionWork } from "@/api/lib/entities/comments/document-mention-work";
import { recordDocumentCommentMentions } from "@/api/lib/entities/comments/document-mentions";
import { createEntityVersionFromBuffer } from "@/api/lib/entity-versions/create-entity-version-from-buffer";
import { deliverFile } from "@/api/lib/file-delivery/delivery";
import { createFileKey } from "@/api/lib/file-key";
import { serverBuiltFileEncryption } from "@/api/lib/files/detect-file-encryption";
import { FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE } from "@/api/lib/folio-collab-mime";
import * as roomOwner from "@/api/lib/folio-collab-rooms";
import { runOwedWork } from "@/api/lib/idempotency/owed-work";
import * as extractionOwner from "@/api/lib/search/process-extraction";
import { fileComparisonObjectKey } from "@/api/lib/uploads/file-comparison/uploads";
import { DOCUMENT_TOOL_SET } from "@/api/mcp/document-tools";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import {
  COMMENT_DATE,
  commentedDocx,
} from "@/api/tests/helpers/commented-docx";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLostCommitEffects } from "@/api/tests/helpers/lost-commit-effects";
import { mcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";
import { executeRowsDatabase } from "@/api/tests/helpers/pglite-rows-scoped-db";
import { testScannedFile } from "@/api/tests/helpers/scanned-file";
import {
  driverScopedDb,
  testTransaction,
} from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type {
  TestDatabase,
  TestDatabaseTransaction,
} from "@/api/tests/security/test-utils";

import { openDesktopEditSessionHandler } from "./open-desktop-edit-session";
import publishFolioCollabVersion from "./publish-folio-collab-version";
import restoreVersion from "./versions/restore";
import uploadVersion from "./versions/upload";

const GENERATION = 3;
/** The file every document starts with. */
const ORIGINAL_SHA256 = "a".repeat(64);

const testClock = createTestClock();

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
let testDb: TestDatabase;
let ids: TestIds;
let store: FakeS3;
let checkpointBytes: Uint8Array<ArrayBuffer>;
/** What the room holds after one more edit. */
let laterBytes: Uint8Array<ArrayBuffer>;
/** A file written elsewhere. */
let uploadedBytes: Uint8Array<ArrayBuffer>;

const docxOf = async (initialText: string) =>
  new Uint8Array(await createDocx(createEmptyDocument({ initialText })));

const seed = async () => {
  checkpointBytes = await docxOf("Nájemné činí 24 000 Kč měsíčně.");
  laterBytes = await docxOf("Nájemné činí 25 000 Kč měsíčně.");
  uploadedBytes = await docxOf("Nájemné činí 26 000 Kč měsíčně.");
};

// timeout: starting the test database initializes the PGlite schema
beforeAll(async () => {
  fixture = await getRlsFixture();
  ({ ids, testDb } = fixture);
  // The longer limit is for the database start only.
  await settledWithin(seed(), { description: "the seed data" });
}, 120_000);

beforeEach(() => {
  store = startFakeS3();
});

afterEach(() => {
  store.stop();
});

afterAll(releaseRlsFixture);

/** A document at version 1 and its room, holding a checkpoint to publish. */
const openRoom = async () => {
  const workspaceId = createSafeId<"workspace">();
  const entityId = createSafeId<"entity">();
  const versionId = createSafeId<"entityVersion">();
  const propertyId = createSafeId<"property">();
  const roomId = createSafeId<"folioCollabRoom">();
  const checkpointFileId = createSafeId<"userFile">();
  await testDb.insert(workspaces).values({
    id: workspaceId,
    organizationId: ids.orgA,
    name: "Nájem Vinohrady",
    reference: workspaceId,
  });
  await testDb.insert(workspaceMembers).values({
    id: createSafeId<"workspaceMember">(),
    workspaceId,
    userId: ids.userA1,
  });
  await testDb.insert(entities).values({
    id: entityId,
    workspaceId,
    kind: "document",
    name: "Nájemní smlouva",
  });
  await testDb
    .insert(entityVersions)
    .values({ id: versionId, workspaceId, entityId, versionNumber: 1 });
  await testDb
    .update(entities)
    .set({ currentVersionId: versionId })
    .where(eq(entities.id, entityId));
  await testDb.insert(properties).values({
    id: propertyId,
    workspaceId,
    name: "File",
    status: "fresh",
    content: { version: 1, type: "file" },
    tool: { version: 1, type: "manual-input" },
  });
  await testDb.insert(fields).values({
    id: createSafeId<"field">(),
    entityVersionId: versionId,
    workspaceId,
    propertyId,
    content: {
      version: 1,
      type: "file",
      id: createSafeId<"userFile">(),
      fileName: "Nájemní smlouva.docx",
      mimeType: DOCX_MIME_TYPE,
      sizeBytes: 2048,
      encrypted: false,
      sha256Hex: ORIGINAL_SHA256,
      pdfFileId: null,
    },
  });
  await testDb.insert(folioCollabRooms).values({
    id: roomId,
    workspaceId,
    entityId,
    propertyId,
    baseVersionId: versionId,
    sourceVersionId: versionId,
    fileName: "Nájemní smlouva.docx",
    generation: GENERATION,
    docxCheckpointFileId: checkpointFileId,
    docxCheckpointSha256Hex: sha256Hex(checkpointBytes),
    docxCheckpointSizeBytes: checkpointBytes.byteLength,
    docxCheckpointUpdatedAt: new Date("2026-11-01T00:00:00Z"),
    yjsSnapshotFileId: createSafeId<"userFile">(),
  });
  store.put(
    envBase.S3_BUCKET,
    createFileKey({
      fileId: checkpointFileId,
      mimeType: DOCX_MIME_TYPE,
      organizationId: ids.orgA,
      workspaceId,
    }),
    checkpointBytes,
    DOCX_MIME_TYPE,
  );
  return { entityId, propertyId, roomId, versionId, workspaceId };
};

type Room = Awaited<ReturnType<typeof openRoom>>;

type Publish = Parameters<typeof publishFolioCollabVersion.handler>[0];

/** What publishes recorded, in order; a test empties it before it looks. */
const publishAudits: AuditEvent[] = [];

const publish = async (
  { roomId, workspaceId }: Room,
  idempotencyKey: string,
  cut: Partial<
    Pick<Publish["body"], "expectedGeneration" | "expectedSha256Hex">
  > = {},
) => {
  const scopedDb = driverScopedDb(
    async <T>(run: (tx: TestDatabaseTransaction) => Promise<T>) =>
      await fixture.scopedQuery([workspaceId], ids.orgA, run, ids.userA1),
  );
  return await publishFolioCollabVersion.handler(
    createTestHandlerContext<Publish>({
      audit: async (_tx, events) => {
        publishAudits.push(...[events].flat());
      },
      body: {
        expectedGeneration: GENERATION,
        expectedSha256Hex: sha256Hex(checkpointBytes),
        idempotencyKey,
        roomId,
        ...cut,
      },
      safeDb: safeDbFromScoped(scopedDb),
      scopedDb,
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
      workspaceId,
    }),
  );
};

/** Stores what the room holds as its next checkpoint. */
const saveCheckpoint = async (
  { roomId, workspaceId }: Room,
  bytes: Uint8Array<ArrayBuffer>,
) => {
  const fileId = createSafeId<"userFile">();
  const key = createFileKey({
    fileId,
    mimeType: DOCX_MIME_TYPE,
    organizationId: ids.orgA,
    workspaceId,
  });
  store.put(envBase.S3_BUCKET, key, bytes, DOCX_MIME_TYPE);
  await testDb
    .update(folioCollabRooms)
    .set({
      docxCheckpointFileId: fileId,
      docxCheckpointSha256Hex: sha256Hex(bytes),
      docxCheckpointSizeBytes: bytes.byteLength,
      docxCheckpointUpdatedAt: new Date("2026-11-02T00:00:00Z"),
    })
    .where(eq(folioCollabRooms.id, roomId));
};

const restore = async (
  { entityId, workspaceId }: Room,
  versionId: SafeId<"entityVersion">,
) => {
  const scopedDb = driverScopedDb(
    async <T>(run: (tx: TestDatabaseTransaction) => Promise<T>) =>
      await fixture.scopedQuery([workspaceId], ids.orgA, run, ids.userA1),
  );
  return await restoreVersion.handler(
    createTestHandlerContext<Parameters<typeof restoreVersion.handler>[0]>({
      audit: async () => undefined,
      params: { workspaceId, entityId, versionId },
      safeDb: safeDbFromScoped(scopedDb),
      scopedDb,
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
      workspaceId,
    }),
  );
};

/** The document's versions, and the bytes a member opens as the current one. */
const readDocument = async ({ entityId, workspaceId }: Room) => {
  const versions = await testDb
    .select({ id: entityVersions.id, number: entityVersions.versionNumber })
    .from(entityVersions)
    .where(eq(entityVersions.entityId, entityId))
    .orderBy(entityVersions.versionNumber);
  const rows = await testDb
    .select({
      content: fields.content,
      fieldId: fields.id,
      versionId: fields.entityVersionId,
    })
    .from(entities)
    .innerJoin(fields, eq(fields.entityVersionId, entities.currentVersionId))
    .where(eq(entities.id, entityId));
  const current = rows.at(0) ?? panic("The document has a current version");
  const file =
    current.content.type === "file"
      ? current.content
      : panic("The current version holds a file");
  return {
    current: current.versionId,
    fieldId: current.fieldId,
    object: store.objects.get(
      `${envBase.S3_BUCKET}/${createFileKey({
        fileId: file.id,
        mimeType: DOCX_MIME_TYPE,
        organizationId: ids.orgA,
        workspaceId,
      })}`,
    ),
    sha256Hex: file.sha256Hex,
    versions,
  };
};

/** Publishes, and lets `meanwhile` happen while the new file is being stored. */
const publishWhile = async (
  room: Room,
  idempotencyKey: string,
  meanwhile: () => Promise<unknown>,
) => {
  const hold = store.holdNext({ method: "PUT", keyIncludes: room.workspaceId });
  const published = publish(room, idempotencyKey);
  await hold.reached;
  await meanwhile();
  hold.release();
  return await published;
};

test("the checkpoint becomes the current version, and the room goes on from it", async () => {
  const room = await openRoom();

  const published = await publish(room, Bun.randomUUIDv7());

  const document = await readDocument(room);
  expect(document.versions).toEqual([
    { id: room.versionId, number: 1 },
    { id: document.current, number: 2 },
  ]);
  expect(published).toMatchObject({
    versionId: document.current,
    versionNumber: 2,
  });
  expect(document.sha256Hex).toBe(sha256Hex(checkpointBytes));
  expect(document.object).toBeDefined();
  const [stored] = await testDb
    .select({
      baseVersionId: folioCollabRooms.baseVersionId,
      checkpoint: folioCollabRooms.docxCheckpointSha256Hex,
    })
    .from(folioCollabRooms)
    .where(eq(folioCollabRooms.id, room.roomId));
  expect(stored).toEqual({
    baseVersionId: document.current,
    checkpoint: null,
  });
});

/** The document as it was when the room opened, holding `comments`. */
const startFrom = async (
  { versionId, workspaceId }: Room,
  comments: Parameters<typeof commentedDocx>[0],
) => {
  const [file] = await testDb
    .select({ content: fields.content })
    .from(fields)
    .where(eq(fields.entityVersionId, versionId));
  if (file?.content.type !== "file") {
    panic("The document has no file");
  }
  store.put(
    envBase.S3_BUCKET,
    createFileKey({
      fileId: file.content.id,
      mimeType: DOCX_MIME_TYPE,
      organizationId: ids.orgA,
      workspaceId,
    }),
    await commentedDocx(comments),
    DOCX_MIME_TYPE,
  );
};

const publishCheckpoint = async (room: Room) => {
  const { docxCheckpointSha256Hex } = await readRoom(room);
  await withLostCommitEffects(
    async () =>
      await publish(room, Bun.randomUUIDv7(), {
        expectedSha256Hex:
          docxCheckpointSha256Hex ?? panic("The checkpoint was not stored"),
      }),
  );
  return (await readDocument(room)).current;
};

const toldOf = async (room: Room) =>
  await testDb
    .select({
      userId: notifications.userId,
      documentComment: notifications.documentComment,
    })
    .from(notifications)
    .where(eq(notifications.entityId, room.entityId));

const runMentions = async (sourceId: string) =>
  await runOwedWork(executeRowsDatabase(testDb), documentCommentMentionWork, {
    sourceId,
  });

/** A room with a colleague to name, and what its author asks to be told. */
const openCommentedRoom = async () => {
  const room = await openRoom();
  await testDb.insert(workspaceMembers).values({
    id: createSafeId<"workspaceMember">(),
    workspaceId: room.workspaceId,
    userId: ids.userA2,
  });
  const named = (commentId: number) => ({
    id: createSafeId<"documentCommentMention">(),
    authorId: ids.userA1,
    commentId,
    label: "@Bob",
    userId: ids.userA2,
    writtenAs: "Eva",
  });
  const wait = async (intents: CommentMentionIntent[]) =>
    await testDb
      .update(folioCollabRooms)
      .set({ commentMentionIntents: intents })
      .where(eq(folioCollabRooms.id, room.roomId));
  return { named, room, wait };
};

const COMMENT = { id: 7, paraId: "5A3B1C2D", text: "Prosím ověřit, @Bob" };

test("a shared edit tells whom its comments name once a published version holds them", async () => {
  const { named, room, wait } = await openCommentedRoom();
  await startFrom(room, []);
  await saveCheckpoint(room, await commentedDocx([COMMENT]));
  // The second comment was written after the checkpoint was stored.
  const later = named(8);
  await wait([named(7), later]);
  const current = await publishCheckpoint(room);
  expect(await toldOf(room)).toEqual([]);

  // Its number is taken by a new comment before the first is told.
  const reused = named(7);
  const { commentMentionIntents } = await readRoom(room);
  await wait([...(commentMentionIntents ?? []), reused]);
  expect(await runMentions(current)).toBe("done");

  expect(await toldOf(room)).toEqual([
    {
      userId: ids.userA2,
      documentComment: {
        date: COMMENT_DATE,
        paraId: COMMENT.paraId,
        propertyId: room.propertyId,
      },
    },
  ]);
  expect((await readRoom(room)).commentMentionIntents).toEqual([later, reused]);
});

test("in a shared edit neither a colleague's comment nor one from before it tells anybody", async () => {
  const { named, room, wait } = await openCommentedRoom();
  const colleagues = {
    ...COMMENT,
    id: 9,
    paraId: "5A3B1C2E",
    author: "Adam",
  };
  await startFrom(room, [COMMENT]);
  await saveCheckpoint(room, await commentedDocx([COMMENT, colleagues]));
  await wait([named(7), named(9)]);
  expect(await runMentions(await publishCheckpoint(room))).toBe("done");
  expect(await toldOf(room)).toEqual([]);
});

test("names sent to a shared edit wait for its next version, and are looked for only in one it published", async () => {
  const { room } = await openCommentedRoom();
  const comment = { ...COMMENT, author: "User A1", text: "Ask @User A2" };
  const send = async () =>
    (
      await testDb.transaction(
        async (tx) =>
          await recordDocumentCommentMentions({
            commentId: comment.id,
            holder: { type: "room", roomId: room.roomId },
            organizationId: ids.orgA,
            tx: testTransaction(tx),
            userId: ids.userA1,
            userIds: [ids.userA2],
            workspaceId: room.workspaceId,
          }),
      )
    ).unwrap().owedSourceId;
  await startFrom(room, []);
  expect(await send()).toBeNull();
  await saveCheckpoint(room, await commentedDocx([comment]));
  await publishCheckpoint(room);
  const late = (await send()) ?? panic("Nothing was owed");
  expect(await runMentions(late)).toBe("done");
  expect(await toldOf(room)).toEqual([
    {
      userId: ids.userA2,
      documentComment: {
        date: COMMENT_DATE,
        paraId: comment.paraId,
        propertyId: room.propertyId,
      },
    },
  ]);
  expect((await readRoom(room)).commentMentionIntents).toBeNull();

  // The comment is deleted and a new one takes its number before the next
  // version: the published one still holds the first, already told of.
  const next = { ...comment, paraId: "5A3B1C2E", text: "And this, @User A2" };
  const early = (await send()) ?? panic("Nothing was owed");
  expect(await runMentions(early)).toBe("done");
  expect((await readRoom(room)).commentMentionIntents).toHaveLength(1);
  await saveCheckpoint(room, await commentedDocx([next]));
  expect(await runMentions(await publishCheckpoint(room))).toBe("done");
  expect(
    (await toldOf(room)).map(({ documentComment }) => documentComment?.paraId),
  ).toEqual([comment.paraId, next.paraId]);
  expect((await readRoom(room)).commentMentionIntents).toBeNull();
});

/** The room's edited state, stored after the version it edits was saved. */
const leaveUnsavedText = async ({ roomId, workspaceId }: Room) => {
  const editedState = new TextEncoder().encode("edited together");
  // Nobody has been in the room for an hour, by the database clock it reads.
  const storedAt = sql`now() - interval '1 hour'`;
  const fileId = createSafeId<"userFile">();
  store.put(
    envBase.S3_BUCKET,
    createFileKey({
      fileId,
      mimeType: FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE,
      organizationId: ids.orgA,
      workspaceId,
    }),
    editedState,
    FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE,
  );
  await testDb
    .update(folioCollabRooms)
    .set({
      seedClaimedAt: storedAt,
      seedClaimedBy: ids.userA1,
      seededAt: storedAt,
      seedState: "seeded",
      yjsSnapshotFileId: fileId,
      yjsSnapshotRevision: 1,
      yjsSnapshotSizeBytes: editedState.byteLength,
      yjsSnapshotUpdatedAt: storedAt,
    })
    .where(eq(folioCollabRooms.id, roomId));
  return sha256Hex(editedState);
};

const readRoom = async ({ roomId }: Room) => {
  const rooms = await testDb
    .select()
    .from(folioCollabRooms)
    .where(eq(folioCollabRooms.id, roomId));
  return rooms.at(0) ?? panic("The document has a room");
};

describe("restoring an older version of a document edited together", () => {
  beforeEach(() => {
    spyOn(extractionOwner, "processExtraction").mockResolvedValue(undefined);
  });
  afterEach(() => {
    mock.restore();
  });

  test("a saved room nobody is in goes on from the restored version", async () => {
    const { named, room, wait } = await openCommentedRoom();
    await publish(room, Bun.randomUUIDv7());
    await testDb
      .update(entities)
      .set({ name: "Nájemní smlouva 2026" })
      .where(eq(entities.id, room.entityId));
    await wait([named(7)]);

    expect(await restore(room, room.versionId)).toMatchObject({
      versionNumber: 3,
    });

    const restored = await readDocument(room);
    expect(restored.sha256Hex).toBe(ORIGINAL_SHA256);
    const moved = await readRoom(room);
    expect(moved).toMatchObject({
      baseVersionId: restored.current,
      // The name of the document now, not of the version restored.
      fileName: "Nájemní smlouva 2026.docx",
      sourceVersionId: restored.current,
      // Its comments are numbered afresh: nobody waits under an old number.
      commentMentionIntents: null,
      seedState: "empty",
      yjsSnapshotUpdatedAt: null,
    });

    await saveCheckpoint(room, checkpointBytes);
    expect(
      await publish(room, Bun.randomUUIDv7(), {
        expectedGeneration: moved.generation,
      }),
    ).toMatchObject({ versionNumber: 4 });
    expect((await readDocument(room)).sha256Hex).toBe(
      sha256Hex(checkpointBytes),
    );
  });

  test.each([
    {
      room: "someone is in",
      refusal: { retryable: true },
      prepare: async ({ roomId }: Room) => {
        await testDb
          .update(folioCollabRooms)
          .set({ lastActivityAt: sql`now()` })
          .where(eq(folioCollabRooms.id, roomId));
      },
    },
    {
      room: "someone has just joined",
      refusal: { retryable: true },
      prepare: async ({ roomId }: Room) => {
        await testDb
          .update(folioCollabRooms)
          .set({
            seedClaimedAt: sql`now()`,
            seedClaimedBy: ids.userA1,
            seedState: "claimed",
          })
          .where(eq(folioCollabRooms.id, roomId));
      },
    },
    {
      room: "with unsaved text",
      refusal: {
        message: "The shared edit of this document has unsaved changes.",
      },
      prepare: leaveUnsavedText,
    },
  ])(
    "a room $room refuses it and can still save",
    async ({ prepare, refusal }) => {
      const room = await openRoom();
      await publish(room, Bun.randomUUIDv7());
      await saveCheckpoint(room, laterBytes);
      await prepare(room);
      const before = {
        document: await readDocument(room),
        room: await readRoom(room),
      };

      expect(await restore(room, room.versionId)).toMatchObject({
        code: 409,
        response: { code: "edit_session_open", ...refusal },
      });

      expect({
        document: await readDocument(room),
        room: await readRoom(room),
      }).toEqual(before);
      expect(
        await publish(room, Bun.randomUUIDv7(), {
          expectedGeneration: before.room.generation,
          expectedSha256Hex: sha256Hex(laterBytes),
        }),
      ).toMatchObject({ versionNumber: 3 });
    },
  );

  test("a second restore that read the room before the first moved it goes through", async () => {
    const room = await openRoom();
    await publish(room, Bun.randomUUIDv7());
    const read = roomOwner.readSavedFolioCollabRooms;
    let first: unknown;
    const reading = spyOn(
      roomOwner,
      "readSavedFolioCollabRooms",
    ).mockImplementation(async (options) => {
      const saved = await read(options);
      reading.mockImplementation(read);
      first = await restore(room, room.versionId);
      return saved;
    });

    const second = await restore(room, room.versionId);

    expect(first).toMatchObject({ versionNumber: 3 });
    expect(second).toMatchObject({ versionNumber: 4 });
    expect((await readRoom(room)).baseVersionId).toBe(
      (await readDocument(room)).current,
    );
  });

  test("a save that changes nothing in the file lets the version be restored", async () => {
    const room = await openRoom();
    await publish(room, Bun.randomUUIDv7());
    const snapshotSha256Hex = await leaveUnsavedText(room);
    await saveCheckpoint(room, checkpointBytes);
    await testDb
      .update(folioCollabRooms)
      .set({ docxCheckpointSnapshotSha256Hex: snapshotSha256Hex })
      .where(eq(folioCollabRooms.id, room.roomId));
    const { current } = await readDocument(room);
    publishAudits.length = 0;
    expect(await publish(room, Bun.randomUUIDv7())).toMatchObject({
      idempotent: true,
      versionNumber: 2,
    });
    expect(publishAudits).toMatchObject([
      {
        action: "update",
        resourceType: "folio_collab_room",
        resourceId: room.roomId,
        changes: {
          savedSnapshotCut: {
            new: { versionId: current, sha256Hex: snapshotSha256Hex },
          },
        },
      },
    ]);

    expect(await restore(room, room.versionId)).toMatchObject({
      versionNumber: 3,
    });

    expect(await readRoom(room)).toMatchObject({
      baseVersionId: (await readDocument(room)).current,
      generation: GENERATION + 1,
      savedSnapshotCut: null,
      seedState: "empty",
      yjsSnapshotUpdatedAt: null,
    });
  });

  test("a room already left behind an older version stays as it is", async () => {
    const room = await openRoom();
    await publish(room, Bun.randomUUIDv7());
    await leaveUnsavedText(room);
    await testDb
      .update(folioCollabRooms)
      .set({
        baseVersionId: room.versionId,
        // Its last save held other text than it holds now.
        savedSnapshotCut: {
          versionId: room.versionId,
          sha256Hex: sha256Hex(checkpointBytes),
        },
      })
      .where(eq(folioCollabRooms.id, room.roomId));
    const before = await readRoom(room);

    expect(await restore(room, room.versionId)).toMatchObject({
      versionNumber: 3,
    });

    expect(await readRoom(room)).toEqual(before);
  });
});

const UPLOADED_NAME = "Nájem - finální (3).docx";

const memberOf = ({ workspaceId }: Room) => {
  const scopedDb = driverScopedDb(
    async <T>(run: (tx: TestDatabaseTransaction) => Promise<T>) =>
      await fixture.scopedQuery([workspaceId], ids.orgA, run, ids.userA1),
  );
  return {
    organizationId: ids.orgA,
    recordAuditEvent: async () => await Promise.resolve(),
    safeDb: safeDbFromScoped(scopedDb),
    scopedDb,
    userId: ids.userA1,
    workspaceId,
  };
};

/** Every way a file becomes the document's next version outside its room. */
const VERSION_WRITERS = {
  "an uploaded version": async (room) => {
    const { safeDb, scopedDb } = memberOf(room);
    const { fieldId } = await readDocument(room);
    return await uploadVersion.handler(
      createTestHandlerContext<Parameters<typeof uploadVersion.handler>[0]>({
        audit: async () => undefined,
        body: {
          entityId: room.entityId,
          expectedFieldId: fieldId,
          file: new File([uploadedBytes], UPLOADED_NAME, {
            type: DOCX_MIME_TYPE,
          }),
        },
        getWorkspaceAccess: async (id) => ({ id, status: "active" }),
        safeDb,
        scopedDb,
        session: { activeOrganizationId: ids.orgA },
        user: { id: ids.userA1 },
        workspaceId: room.workspaceId,
      }),
    );
  },
  "a file replaced from the browser": async (room) => {
    const member = memberOf(room);
    const expectedCurrentVersionId = (await readDocument(room)).current;
    const uploadId = createSafeId<"pendingUpload">();
    const claimRequestId = Bun.randomUUIDv7();
    const declaredSha256Hex = sha256Hex(uploadedBytes);
    await testDb.insert(pendingUploads).values({
      id: uploadId,
      workspaceId: room.workspaceId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      purpose: "entity_version",
      purposeData: {
        type: "entity_version",
        entityId: room.entityId,
        expectedCurrentVersionId,
      },
      declaredName: UPLOADED_NAME,
      declaredMime: DOCX_MIME_TYPE,
      declaredSize: uploadedBytes.byteLength,
      declaredSha256: declaredSha256Hex,
      status: "scanning",
      claimedByRequestId: claimRequestId,
      expiresAt: new Date("2099-01-01T00:00:00Z"),
    });
    const fileBuffer = uploadedBytes.slice().buffer;
    return await Result.gen(() =>
      finalizeEntityVersion({
        ...member,
        claimRequestId,
        declaredMime: DOCX_MIME_TYPE,
        declaredName: UPLOADED_NAME,
        declaredSha256Hex,
        declaredSize: uploadedBytes.byteLength,
        fileBuffer,
        promoteTmpObject: async (objectKey) => {
          store.put(
            envBase.S3_BUCKET,
            objectKey,
            uploadedBytes,
            DOCX_MIME_TYPE,
          );
          const intent = await reserveObjectCleanupIntent({
            ...member,
            objectKey,
          });
          return Result.ok({
            cleanup: async () => undefined,
            intentId: intent.unwrap(),
          });
        },
        purposeData: {
          type: "entity_version",
          entityId: room.entityId,
          expectedCurrentVersionId,
        },
        scanned: testScannedFile({
          bytes: fileBuffer,
          mimeType: DOCX_MIME_TYPE,
        }),
        scanWarnings: undefined,
        uploadId,
      }),
    );
  },
  "a file an agent saves": async (room) => {
    const member = memberOf(room);
    const uploadId = createSafeId<"fileComparisonUpload">();
    await testDb.insert(fileComparisonUploads).values({
      id: uploadId,
      organizationId: ids.orgA,
      userId: ids.userA1,
      kind: "delivery",
      declaredName: UPLOADED_NAME,
      declaredSize: uploadedBytes.byteLength,
      status: "ready",
      expiresAt: new Date("2099-01-01T00:00:00Z"),
    });
    store.put(
      envBase.S3_BUCKET,
      fileComparisonObjectKey({ organizationId: ids.orgA, uploadId }),
      uploadedBytes,
    );
    const delivery = (
      await deliverFile({
        bytes: uploadedBytes,
        contentType: DOCX_MIME_TYPE,
        downloadUrl: "https://storage.example.test/file",
        expiresAt: "2099-01-01T00:00:00.000Z",
        fileName: UPLOADED_NAME,
        owner: {
          organizationId: ids.orgA,
          source: { type: "temporary", uploadId },
          userId: ids.userA1,
        },
      })
    ).unwrap();
    const { workspaceId } = room;
    return await mcpToolHandler(
      DOCUMENT_TOOL_SET,
      "save_document",
    )({
      args: { document_id: room.entityId, download_url: delivery.downloadUrl },
      context: authorizedMcpContextForTest({
        ...member,
        accessibleWorkspaceIds: [workspaceId],
        accessibleWorkspaceIdSet: new Set([workspaceId]),
        accessibleWorkspaceStatusById: new Map([[workspaceId, "active"]]),
        accessibleWorkspaces: [{ id: workspaceId, status: "active" }],
        grantedScopes: [],
        memberRole: "owner",
        userEmail: "member@example.test",
      }),
    });
  },
  "a filled template or a SharePoint import": async (room) =>
    await createEntityVersionFromBuffer({
      ...memberOf(room),
      authority: CALLER_AUTHORIZED,
      buffer: uploadedBytes.slice(),
      encryption: serverBuiltFileEncryption(),
      entityId: room.entityId,
      fileName: UPLOADED_NAME,
      mimeType: DOCX_MIME_TYPE,
      source: null,
      writePolicy: { type: "replace-current-file" },
    }),
  "changed document properties": async (room) =>
    await updateDocumentProperties({
      ...memberOf(room),
      fieldId: (await readDocument(room)).fieldId,
      values: { title: "Nájemní smlouva" },
    }),
  "an edit the assistant applies": async (room) => {
    const writer = { ...memberOf(room), authority: CALLER_AUTHORIZED };
    const { current, fieldId } = await readDocument(room);
    const cleared = await clearLinkedAgentWrite({
      bytes: uploadedBytes,
      entityId: room.entityId,
      expectedCurrentVersionId: current,
      filePropertyId: room.propertyId,
      now: new Date(testClock.now()),
      writer,
    });
    return await createEntityVersionFromBuffer({
      ...writer,
      buffer: uploadedBytes.slice(),
      encryption: serverBuiltFileEncryption(),
      entityId: room.entityId,
      fileName: UPLOADED_NAME,
      mimeType: DOCX_MIME_TYPE,
      source: null,
      writePolicy: {
        type: "automatic-docx-edit",
        expectedCurrentVersionId: current,
        filePropertyId: room.propertyId,
        linkedWrite: cleared.unwrap(),
        replacedFileFieldId: fieldId,
      },
    });
  },
} satisfies Record<string, (room: Room) => Promise<unknown>>;

const refusedRequest = (message: unknown) => ({
  code: 409,
  response: { code: "edit_session_open", message },
});
const refusedResult = (message: unknown) => ({
  status: "error",
  error: { message },
});

/** How each caller hears that the version was not written. */
const REFUSALS = {
  "an uploaded version": refusedRequest,
  "a file replaced from the browser": (message: unknown) => ({
    status: "error",
    error: { code: "edit_session_open", message, status: 409 },
  }),
  "a file an agent saves": (message: unknown) => ({
    status: "error",
    error: { code: "conflict", message },
  }),
  "a filled template or a SharePoint import": refusedResult,
  "changed document properties": refusedRequest,
  "an edit the assistant applies": refusedResult,
} satisfies Record<keyof typeof VERSION_WRITERS, unknown>;

const writers = [
  "an uploaded version",
  "a file replaced from the browser",
  "a file an agent saves",
  "a filled template or a SharePoint import",
  "changed document properties",
  "an edit the assistant applies",
] as const satisfies (keyof typeof VERSION_WRITERS)[];
const writerCases = writers.map((writer) => ({
  refusal: REFUSALS[writer],
  write: VERSION_WRITERS[writer],
  writer,
}));

/** A shared edit whose stored text is the text of the current version. */
const saveUnchangedText = async (room: Room) => {
  const snapshotSha256Hex = await leaveUnsavedText(room);
  await saveCheckpoint(room, checkpointBytes);
  await testDb
    .update(folioCollabRooms)
    .set({ docxCheckpointSnapshotSha256Hex: snapshotSha256Hex })
    .where(eq(folioCollabRooms.id, room.roomId));
  await publish(room, Bun.randomUUIDv7());
};

describe("a new version of a document edited together", () => {
  beforeEach(() => {
    // The work a stored version starts afterwards runs in other queues.
    spyOn(capture, "detached").mockImplementation(() => undefined);
    spyOn(extractionOwner, "processExtraction").mockResolvedValue(undefined);
  });
  afterEach(() => {
    mock.restore();
  });

  test.each(
    writerCases.flatMap((entry) => [
      {
        ...entry,
        message: expect.stringMatching(/active edit session|open for editing/u),
        prepare: async (room: Room) => {
          await leaveUnsavedText(room);
          await testDb
            .update(folioCollabRooms)
            .set({ lastActivityAt: sql`now()` })
            .where(eq(folioCollabRooms.id, room.roomId));
        },
        state: "someone is typing in",
      },
      {
        ...entry,
        message: expect.stringContaining("unsaved changes"),
        prepare: leaveUnsavedText,
        state: "holds unsaved text",
      },
    ]),
  )(
    "$writer is refused while the shared edit $state, which can still save",
    async ({ message, prepare, refusal, write }) => {
      const room = await openRoom();
      await publish(room, Bun.randomUUIDv7());
      await saveCheckpoint(room, laterBytes);
      await prepare(room);
      const before = {
        document: await readDocument(room),
        room: await readRoom(room),
      };

      expect(await write(room)).toMatchObject(refusal(message));

      expect({
        document: await readDocument(room),
        room: await readRoom(room),
      }).toEqual(before);
      expect(
        await publish(room, Bun.randomUUIDv7(), {
          expectedSha256Hex: sha256Hex(laterBytes),
        }),
      ).toMatchObject({ versionNumber: 3 });
    },
  );

  test.each(writerCases)(
    "$writer moves a saved shared edit on, whose next save follows it",
    async ({ write }) => {
      const room = await openRoom();
      await publish(room, Bun.randomUUIDv7());
      await saveUnchangedText(room);

      await write(room);

      const written = await readDocument(room);
      expect(written.versions).toHaveLength(3);
      const moved = await readRoom(room);
      expect(moved).toMatchObject({
        baseVersionId: written.current,
        // The document keeps its name, whatever the new file was called.
        fileName: "Nájemní smlouva.docx",
        generation: GENERATION + 1,
        seedState: "empty",
        sourceVersionId: written.current,
        yjsSnapshotUpdatedAt: null,
      });
      await saveCheckpoint(room, laterBytes);
      expect(
        await publish(room, Bun.randomUUIDv7(), {
          expectedGeneration: moved.generation,
          expectedSha256Hex: sha256Hex(laterBytes),
        }),
      ).toMatchObject({ versionNumber: 4 });
    },
  );

  test("text stored after the upload read the shared edit refuses the upload", async () => {
    const room = await openRoom();
    await publish(room, Bun.randomUUIDv7());
    await saveUnchangedText(room);
    const read = roomOwner.readSavedFolioCollabRooms;
    const reading = spyOn(
      roomOwner,
      "readSavedFolioCollabRooms",
    ).mockImplementation(async (options) => {
      const saved = await read(options);
      reading.mockImplementation(read);
      await leaveUnsavedText(room);
      return saved;
    });

    expect(
      await VERSION_WRITERS["a file replaced from the browser"](room),
    ).toMatchObject({
      error: { code: "edit_session_open", status: 409 },
    });

    expect((await readDocument(room)).versions).toHaveLength(2);
    expect((await readRoom(room)).generation).toBe(GENERATION);
  });
});

const openDraft = async (room: Room, onExpiry?: "finalize") =>
  await Result.gen(() =>
    openDesktopEditSessionHandler({
      ...memberOf(room),
      body: {
        entityId: room.entityId,
        onExpiry,
        propertyId: room.propertyId,
      },
      source: { kind: "background", reason: "shared edit test" },
    }),
  );

const openInWord = async (room: Room) => await openDraft(room);

const readSessions = async ({ entityId }: Room) =>
  await testDb
    .select({
      baseVersionId: desktopEditSessions.baseVersionId,
      status: desktopEditSessions.status,
    })
    .from(desktopEditSessions)
    .where(eq(desktopEditSessions.entityId, entityId));

const joinNow = async ({ roomId }: Room) => {
  await testDb
    .update(folioCollabRooms)
    .set({ lastActivityAt: sql`now()` })
    .where(eq(folioCollabRooms.id, roomId));
};

describe("opening in Word a document edited together", () => {
  test.each([
    {
      message: expect.stringContaining("active edit session"),
      prepare: async (room: Room) => {
        await leaveUnsavedText(room);
        await joinNow(room);
      },
      state: "someone is typing in",
    },
    {
      message: expect.stringContaining("unsaved changes"),
      prepare: leaveUnsavedText,
      state: "holds unsaved text",
    },
  ])(
    "is refused while the shared edit $state, which can still save",
    async ({ message, prepare }) => {
      const room = await openRoom();
      const neighbour = await openRoom();
      await publish(room, Bun.randomUUIDv7());
      await saveCheckpoint(room, laterBytes);
      await prepare(room);
      const before = await readRoom(room);

      expect(await openInWord(room)).toMatchObject({
        error: { code: "edit_session_open", message, status: 409 },
      });

      expect(await readSessions(room)).toEqual([]);
      expect(await readRoom(room)).toEqual(before);
      expect(await openInWord(neighbour)).toMatchObject({ status: "ok" });
      expect(
        await publish(room, Bun.randomUUIDv7(), {
          expectedSha256Hex: sha256Hex(laterBytes),
        }),
      ).toMatchObject({ versionNumber: 3 });
    },
  );

  test("goes ahead over a saved shared edit, which stays as it is until the draft is saved", async () => {
    const room = await openRoom();
    await publish(room, Bun.randomUUIDv7());
    await saveUnchangedText(room);
    const before = await readRoom(room);

    expect(await openInWord(room)).toMatchObject({
      status: "ok",
      value: { baseVersionNumber: 2 },
    });

    expect(await readSessions(room)).toEqual([
      { baseVersionId: (await readDocument(room)).current, status: "open" },
    ]);
    expect(await readRoom(room)).toEqual(before);
  });

  test("a draft left open is picked up again only once the shared edit is saved", async () => {
    const room = await openRoom();
    await publish(room, Bun.randomUUIDv7());
    const { current } = await readDocument(room);
    const draftId = createSafeId<"desktopEditSession">();
    await testDb.insert(desktopEditSessions).values({
      id: draftId,
      workspaceId: room.workspaceId,
      entityId: room.entityId,
      propertyId: room.propertyId,
      baseVersionId: current,
      createdBy: ids.userA1,
      fileType: "docx",
      fileName: UPLOADED_NAME,
      checkpointFileId: createSafeId<"userFile">(),
      checkpointSha256Hex: sha256Hex(uploadedBytes),
      checkpointSizeBytes: uploadedBytes.byteLength,
      checkpointUpdatedAt: new Date("2026-11-01T00:00:00Z"),
      onExpiry: "finalize",
      sessionTokenHash: "0".repeat(64),
      tokenExpiresAt: new Date("2026-11-01T00:02:00Z"),
    });
    const text = await leaveUnsavedText(room);

    expect(await openDraft(room, "finalize")).toMatchObject({
      error: { code: "edit_session_open", status: 409 },
    });
    expect(await readSessions(room)).toEqual([
      { baseVersionId: current, status: "open" },
    ]);

    await testDb
      .update(folioCollabRooms)
      .set({ savedSnapshotCut: { versionId: current, sha256Hex: text } })
      .where(eq(folioCollabRooms.id, room.roomId));
    expect(await openDraft(room, "finalize")).toMatchObject({
      status: "ok",
      value: { resumedFromCheckpoint: true, sessionId: draftId },
    });
  });
});

test.each([
  { repeat: "after the first finished" },
  { repeat: "while the first still stores its file" },
])("a request repeated $repeat adds no second version", async ({ repeat }) => {
  const room = await openRoom();
  const key = Bun.randomUUIDv7();
  const answers: unknown[] = [];
  const request = async () => {
    answers.push(await publish(room, key));
  };

  if (repeat === "after the first finished") {
    await request();
    await request();
  } else {
    answers.push(await publishWhile(room, key, request));
  }

  const { current, versions } = await readDocument(room);
  expect(versions).toHaveLength(2);
  expect(answers).toEqual([
    expect.objectContaining({ versionId: current, versionNumber: 2 }),
    expect.objectContaining({ versionId: current, versionNumber: 2 }),
  ]);
});

const archiveMatter = async ({ workspaceId }: Room) =>
  await testDb
    .update(workspaces)
    .set({ status: WORKSPACE_STATUS.archived })
    .where(eq(workspaces.id, workspaceId));

const MATTER_NOT_WRITABLE = {
  code: 409,
  response: { message: "This document cannot be published right now." },
};

test("a matter archived while the checkpoint is read stores and publishes nothing", async () => {
  const room = await openRoom();
  const read = store.holdNext({ method: "GET", keyIncludes: room.workspaceId });

  const publishing = publish(room, Bun.randomUUIDv7());
  await read.reached;
  await archiveMatter(room);
  read.release();

  expect(await publishing).toMatchObject(MATTER_NOT_WRITABLE);
  expect(store.requests.filter(({ method }) => method === "PUT")).toEqual([]);
  expect((await readDocument(room)).versions).toHaveLength(1);
});

test("a key used for one checkpoint publishes no other", async () => {
  const room = await openRoom();
  const key = Bun.randomUUIDv7();
  await publish(room, key);

  const reused = await publish(room, key, {
    expectedSha256Hex: "f".repeat(64),
  });

  expect(reused).toMatchObject({
    code: 409,
    response: { code: "folio_collab_idempotency_key_reused" },
  });
  expect((await readDocument(room)).versions).toHaveLength(2);
});

test.each([
  {
    change: "a newer checkpoint is saved",
    apply: async ({ roomId }: Room) =>
      await testDb
        .update(folioCollabRooms)
        .set({ docxCheckpointSha256Hex: "b".repeat(64) })
        .where(eq(folioCollabRooms.id, roomId)),
    answer: {
      code: 409,
      response: { code: "folio_collab_checkpoint_changed" },
    },
  },
  {
    change: "the room starts over",
    apply: async ({ roomId }: Room) =>
      await testDb
        .update(folioCollabRooms)
        .set({ generation: GENERATION + 1 })
        .where(eq(folioCollabRooms.id, roomId)),
    answer: {
      code: 409,
      response: { code: "folio_collab_checkpoint_changed" },
    },
  },
  {
    change: "the room is closed",
    apply: async ({ roomId }: Room) =>
      await testDb
        .delete(folioCollabRooms)
        .where(eq(folioCollabRooms.id, roomId)),
    answer: { code: 404 },
  },
  {
    change: "the document is locked",
    apply: async ({ entityId }: Room) =>
      await testDb
        .update(entities)
        .set({ readOnly: true })
        .where(eq(entities.id, entityId)),
    answer: { code: 409 },
  },
  {
    change: "the matter is archived",
    apply: archiveMatter,
    answer: MATTER_NOT_WRITABLE,
  },
])(
  "nothing is published when $change in the meantime",
  async ({ answer, apply }) => {
    const room = await openRoom();

    const refused = await publishWhile(
      room,
      Bun.randomUUIDv7(),
      async () => await apply(room),
    );

    expect(refused).toMatchObject(answer);
    const { current, versions } = await readDocument(room);
    expect(current).toBe(room.versionId);
    expect(versions).toHaveLength(1);
    expect(
      await testDb.$count(
        folioCollabPublications,
        eq(folioCollabPublications.entityId, room.entityId),
      ),
    ).toBe(0);
  },
);
