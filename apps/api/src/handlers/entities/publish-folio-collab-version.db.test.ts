/**
 * Publishing takes one checkpoint of a collaboration room and makes it the
 * next version of the document. The checkpoint is read and stored again before
 * the room is locked, so whatever happened to the room in that time has to be
 * noticed under the lock: members never get a version they did not ask for,
 * and a repeated request never adds a second one.
 */

import { panic } from "better-result";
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
import { createDocx, createEmptyDocument } from "@stll/folio-core/server";
import { sha256Hex } from "@stll/sha256/node";
import { settledWithin } from "@stll/test-kit";

import { safeDbFromScoped } from "@/api/db/safe-db";
import {
  entities,
  entityVersions,
  fields,
  folioCollabPublications,
  folioCollabRooms,
  properties,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import type { AuditEvent } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createFileKey } from "@/api/lib/file-key";
import { FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE } from "@/api/lib/folio-collab-mime";
import * as roomOwner from "@/api/lib/folio-collab-rooms";
import * as extractionOwner from "@/api/lib/search/process-extraction";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type {
  TestDatabase,
  TestDatabaseTransaction,
} from "@/api/tests/security/test-utils";

import publishFolioCollabVersion from "./publish-folio-collab-version";
import restoreVersion from "./versions/restore";

const GENERATION = 3;
/** The file every document starts with. */
const ORIGINAL_SHA256 = "a".repeat(64);

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
let testDb: TestDatabase;
let ids: TestIds;
let store: FakeS3;
let checkpointBytes: Uint8Array<ArrayBuffer>;
/** What the room holds after one more edit. */
let laterBytes: Uint8Array<ArrayBuffer>;

const docxOf = async (initialText: string) =>
  new Uint8Array(await createDocx(createEmptyDocument({ initialText })));

const seed = async () => {
  checkpointBytes = await docxOf("Nájemné činí 24 000 Kč měsíčně.");
  laterBytes = await docxOf("Nájemné činí 25 000 Kč měsíčně.");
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
  return { entityId, roomId, versionId, workspaceId };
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
    .select({ content: fields.content, versionId: fields.entityVersionId })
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
    const room = await openRoom();
    await publish(room, Bun.randomUUIDv7());

    expect(await restore(room, room.versionId)).toMatchObject({
      versionNumber: 3,
    });

    const restored = await readDocument(room);
    expect(restored.sha256Hex).toBe(ORIGINAL_SHA256);
    const moved = await readRoom(room);
    expect(moved).toMatchObject({
      baseVersionId: restored.current,
      sourceVersionId: restored.current,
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
