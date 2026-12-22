/**
 * Collaboration stores each file before the row that names it: a room's
 * snapshot, its DOCX checkpoint, and a published version. A writer whose
 * commit does not answer cannot tell a stored row from a refused one, so the
 * file's fate follows the row: named by it, the file stays; otherwise it goes.
 */

import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";
import * as yjs from "yjs";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { serveCanonicalYjsRoom } from "@stll/folio-core/controller/canonicalYjsRoom";
import {
  createDocx,
  createEmptyDocument,
  FolioDocxReviewer,
} from "@stll/folio-core/server";
import { sha256Hex } from "@stll/sha256/node";
import { createTestClock } from "@stll/test-kit";

import type { ScopedDb } from "@/api/db/safe-db";
import { safeDbFromScoped } from "@/api/db/safe-db";
import {
  bufferObjectCleanupIntents,
  entities,
  entityVersions,
  fields,
  folioCollabRooms,
  properties,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { createSafeId } from "@/api/lib/branded-types";
import { createFileKey } from "@/api/lib/file-key";
import { FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE } from "@/api/lib/folio-collab-mime";
import { storeFolioCollabSnapshot } from "@/api/lib/folio-collab-rooms";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withCommitFault } from "@/api/tests/helpers/commit-faults";
import type { CommitFault } from "@/api/tests/helpers/commit-faults";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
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

import { createCheckpointFolioCollabRoom } from "./checkpoint-folio-collab-room";
import publishFolioCollabVersion from "./publish-folio-collab-version";

const GENERATION = 1;
const clock = createTestClock();
let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
let testDb: TestDatabase;
let ids: TestIds;
let fake: FakeS3;
let sourceBytes: Uint8Array;
let snapshotBytes: Uint8Array;

beforeAll(async () => {
  fixture = await getRlsFixture();
  ({ ids, testDb } = fixture);
  sourceBytes = new Uint8Array(
    await createDocx(createEmptyDocument({ initialText: "Smluvní text." })),
  );
  const { document, snapshot } = await FolioDocxReviewer.openRoomBase(
    sourceBytes.slice().buffer,
  );
  const room = new yjs.Doc();
  serveCanonicalYjsRoom({ doc: room, snapshot, document }).unwrap().stop();
  snapshotBytes = yjs.encodeStateAsUpdate(room);
  room.destroy();
});

beforeEach(() => {
  fake = startFakeS3();
});

afterEach(() => {
  fake.stop();
});

afterAll(async () => {
  await releaseRlsFixture();
});

/** A matter with one DOCX and a room its author is about to seed. */
const openRoom = async () => {
  const workspaceId = createSafeId<"workspace">();
  const entityId = createSafeId<"entity">();
  const versionId = createSafeId<"entityVersion">();
  const propertyId = createSafeId<"property">();
  const fileId = createSafeId<"userFile">();
  const roomId = createSafeId<"folioCollabRoom">();
  await testDb.insert(workspaces).values({
    id: workspaceId,
    organizationId: ids.orgA,
    name: "Collaboration files",
    reference: workspaceId,
  });
  await testDb.insert(workspaceMembers).values({
    id: createSafeId<"workspaceMember">(),
    workspaceId,
    userId: ids.userA1,
  });
  await testDb
    .insert(entities)
    .values({ id: entityId, workspaceId, kind: "document", name: "Document" });
  await testDb
    .insert(entityVersions)
    .values({ id: versionId, workspaceId, entityId });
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
      id: fileId,
      fileName: "contract.docx",
      mimeType: DOCX_MIME_TYPE,
      sizeBytes: sourceBytes.byteLength,
      encrypted: false,
      sha256Hex: sha256Hex(sourceBytes),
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
    fileName: "contract.docx",
    generation: GENERATION,
    seedState: "claimed",
    seedClaimedAt: new Date(clock.now()),
    seedClaimedBy: ids.userA1,
    savedSnapshotCut: { versionId, sha256Hex: sha256Hex(snapshotBytes) },
    docxCheckpointFileId: createSafeId<"userFile">(),
    yjsSnapshotFileId: createSafeId<"userFile">(),
  });
  fake.put(
    envBase.S3_BUCKET,
    createFileKey({
      fileId,
      mimeType: DOCX_MIME_TYPE,
      organizationId: ids.orgA,
      workspaceId,
    }),
    sourceBytes,
    DOCX_MIME_TYPE,
  );
  const scopedDb = driverScopedDb(
    async <T>(run: (tx: TestDatabaseTransaction) => Promise<T>) =>
      await fixture.scopedQuery([workspaceId], ids.orgA, run, ids.userA1),
  );
  return { entityId, propertyId, roomId, scopedDb, versionId, workspaceId };
};

type OpenRoom = Awaited<ReturnType<typeof openRoom>>;

const readRoom = async ({ roomId }: OpenRoom) => {
  const [room] = await testDb
    .select({
      checkpointFileId: folioCollabRooms.docxCheckpointFileId,
      checkpointSha256Hex: folioCollabRooms.docxCheckpointSha256Hex,
      snapshotFileId: folioCollabRooms.yjsSnapshotFileId,
      snapshotRevision: folioCollabRooms.yjsSnapshotRevision,
    })
    .from(folioCollabRooms)
    .where(eq(folioCollabRooms.id, roomId));
  return room ?? panic("The room is stored");
};

const storeSnapshot = async (room: OpenRoom, scopedDb: ScopedDb) =>
  await storeFolioCollabSnapshot({
    authority: { type: "participant", userId: ids.userA1 },
    expectedGeneration: GENERATION,
    expectedSnapshotRevision: 0,
    snapshotBytes,
    value: {
      organizationId: ids.orgA,
      roomId: room.roomId,
      scopedDb,
      workspaceId: room.workspaceId,
    },
  });

type RequestOptions = {
  recordAuditEvent?: () => Promise<void>;
  room: OpenRoom;
  scopedDb: ScopedDb;
};

const requestContext = ({
  recordAuditEvent = async () => undefined,
  room,
  scopedDb,
}: RequestOptions) => ({
  createAuditRecorder: () => recordAuditEvent,
  memberRole: sessionMemberRole("owner"),
  recordAuditEvent,
  request: new Request("https://example.test/collaboration"),
  safeDb: safeDbFromScoped(scopedDb),
  session: { id: "fixture-session", activeOrganizationId: ids.orgA },
  user: { id: ids.userA1, email: "editor@example.test" },
  workspaceId: room.workspaceId,
});

const checkpoint = async (options: RequestOptions) => {
  const { handler } = createCheckpointFolioCollabRoom(async () => null);
  return await handler(
    asTestRaw<Parameters<typeof handler>[0]>({
      ...requestContext(options),
      body: {
        expectedGeneration: GENERATION,
        expectedSnapshotRevision: 1,
        roomId: options.room.roomId,
      },
      route:
        "/v1/entities/:workspaceId/folio-collab-rooms/checkpoint" satisfies ApiRoutePath,
    }),
  );
};

const publish = async (options: RequestOptions) => {
  const { checkpointSha256Hex } = await readRoom(options.room);
  const { handler } = publishFolioCollabVersion;
  return await handler(
    asTestRaw<Parameters<typeof handler>[0]>({
      ...requestContext(options),
      body: {
        expectedGeneration: GENERATION,
        expectedSha256Hex:
          checkpointSha256Hex ?? panic("The room has a checkpoint"),
        idempotencyKey: Bun.randomUUIDv7(),
        roomId: options.room.roomId,
      },
      route:
        "/v1/entities/:workspaceId/folio-collab-rooms/publish-version" satisfies ApiRoutePath,
    }),
  );
};

/** The one object `write` stored, and what became of it and its intent. */
const fateOfWrite = async <T>(write: () => Promise<T>) => {
  const before = fake.requests.length;
  const result = await write();
  const [key, ...others] = fake.requests
    .slice(before)
    .flatMap((request) => (request.method === "PUT" ? [request.key] : []));
  if (key === undefined || others.length > 0) {
    return panic("The writer stores exactly one object");
  }
  const intents = await testDb
    .select({ id: bufferObjectCleanupIntents.id })
    .from(bufferObjectCleanupIntents)
    .where(eq(bufferObjectCleanupIntents.objectKey, key));
  return {
    intents,
    isStored: fake.objects.has(`${envBase.S3_BUCKET}/${key}`),
    key,
    result,
  };
};

const FAULTS = [
  { fault: "commit-answer-lost", committed: true },
  { fault: "commit-lost", committed: false },
] as const satisfies { fault: CommitFault; committed: boolean }[];

describe("collaboration files follow the row that names them", () => {
  test.each(FAULTS)(
    "a room snapshot after $fault",
    async ({ committed, fault }) => {
      const room = await openRoom();
      const faulty = withCommitFault(room.scopedDb, fault);
      const markingStore: ScopedDb = async (run) =>
        await faulty.scopedDb(async (tx) => {
          const value = await run(tx);
          // Only the publishing transaction answers with a stored revision.
          if (
            typeof value === "object" &&
            value !== null &&
            "snapshotRevision" in value
          ) {
            await faulty.insideWrite();
          }
          return value;
        });

      const { intents, isStored, key, result } = await fateOfWrite(
        async () => await storeSnapshot(room, markingStore),
      );

      expect(Result.isError(result)).toBe(true);
      const { snapshotFileId, snapshotRevision } = await readRoom(room);
      const namedKey = createFileKey({
        fileId: snapshotFileId,
        mimeType: FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE,
        organizationId: ids.orgA,
        workspaceId: room.workspaceId,
      });
      expect(snapshotRevision).toBe(committed ? 1 : 0);
      expect(namedKey === key).toBe(committed);
      expect(isStored).toBe(committed);
      expect(intents).toEqual([]);
    },
  );

  test.each(FAULTS)(
    "a room checkpoint after $fault",
    async ({ committed, fault }) => {
      const room = await openRoom();
      (await storeSnapshot(room, room.scopedDb)).unwrap();
      const faulty = withCommitFault(room.scopedDb, fault);

      const { intents, isStored, key, result } = await fateOfWrite(
        async () =>
          await checkpoint({
            recordAuditEvent: faulty.insideWrite,
            room,
            scopedDb: faulty.scopedDb,
          }),
      );

      expect(result).not.toHaveProperty("downloadUrl");
      const { checkpointFileId, checkpointSha256Hex } = await readRoom(room);
      const namedKey = createFileKey({
        fileId: checkpointFileId,
        mimeType: DOCX_MIME_TYPE,
        organizationId: ids.orgA,
        workspaceId: room.workspaceId,
      });
      expect(checkpointSha256Hex !== null).toBe(committed);
      expect(namedKey === key).toBe(committed);
      expect(isStored).toBe(committed);
      expect(intents).toEqual([]);
    },
  );

  test.each(FAULTS)(
    "a published version after $fault",
    async ({ committed, fault }) => {
      const room = await openRoom();
      (await storeSnapshot(room, room.scopedDb)).unwrap();
      expect(
        await checkpoint({ room, scopedDb: room.scopedDb }),
      ).toHaveProperty("sha256Hex");
      const faulty = withCommitFault(room.scopedDb, fault);

      const { intents, isStored, key, result } = await fateOfWrite(
        async () =>
          await publish({
            recordAuditEvent: faulty.insideWrite,
            room,
            scopedDb: faulty.scopedDb,
          }),
      );

      expect(result).not.toHaveProperty("versionId");
      const [current] = await testDb
        .select({ content: fields.content, versionId: fields.entityVersionId })
        .from(entities)
        .innerJoin(
          fields,
          eq(fields.entityVersionId, entities.currentVersionId),
        )
        .where(eq(entities.id, room.entityId));
      const file =
        current?.content.type === "file"
          ? current.content
          : panic("The current version holds a file");
      const namedKey = createFileKey({
        fileId: file.id,
        mimeType: DOCX_MIME_TYPE,
        organizationId: ids.orgA,
        workspaceId: room.workspaceId,
      });
      expect(current?.versionId === room.versionId).toBe(!committed);
      expect(namedKey === key).toBe(committed);
      expect(isStored).toBe(committed);
      expect(intents).toEqual([]);
    },
  );
});
