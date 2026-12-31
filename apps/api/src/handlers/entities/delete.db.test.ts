import { panic, Result } from "better-result";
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
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { organization, user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  documentProcessingRuns,
  entities,
  entityDeletionCleanupRequests,
  entityVersions,
  fields,
  folioCollabRooms,
  legalHolds,
  properties,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import type { AuditEvent } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { LIMITS } from "@/api/lib/limits";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTransactionJournal,
  JOURNAL,
} from "@/api/tests/helpers/transaction-journal";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { deleteEntitiesHandler } from "./delete";
import type { DeleteEntitiesHandlerProps } from "./delete";

const SEEDED_AT = new Date("2026-10-01T12:00:00.000Z");

/** The journal entry of one cleanup request reaching the queue. */
const HANDOFF = "handoff";

let db: TestDatabase;
const orgIds: SafeId<"organization">[] = [];
const userIds: SafeId<"user">[] = [];
const storages: FakeS3[] = [];

// timeout: Boot the shared PGlite engine and complete schema before assertions.
beforeAll(
  async () => {
    db = await getTestDb();
  },
  { timeout: 30_000 },
);

afterEach(() => {
  for (const storage of storages.splice(0)) {
    storage.stop();
  }
  mock.restore();
});

afterAll(async () => {
  if (orgIds.length > 0) {
    await db
      .delete(legalHolds)
      .where(inArray(legalHolds.organizationId, orgIds));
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
  const journal = createTransactionJournal();
  const storage = startFakeS3();
  storages.push(storage);
  const safeDb = asTestRaw<SafeDb>(
    createSafeDb(journal.watch(db), [workspaceId], organizationId, userId),
  );
  const events: AuditEvent[] = [];
  const handedOff: { s3Keys: string[] }[] = [];
  return {
    events,
    handedOff,
    journal,
    organizationId,
    other,
    safeDb,
    storage,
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
          deletedByUserId: userId,
          enqueueCleanup: async (requestId) => {
            journal.note(HANDOFF);
            const [request] = await db
              .select({ s3Keys: entityDeletionCleanupRequests.s3Keys })
              .from(entityDeletionCleanupRequests)
              .where(eq(entityDeletionCleanupRequests.id, requestId));
            handedOff.push({ s3Keys: request?.s3Keys ?? [] });
          },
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

type Matter = Awaited<ReturnType<typeof seedFolders>>;

/** A document in `parentId` whose versions hold the given files, oldest first. */
const storeDocument = async (
  { workspaceId }: Matter,
  {
    parentId,
    files,
  }: { parentId: SafeId<"entity">; files: ReturnType<typeof newFile>[] },
) => {
  const documentId = createSafeId<"entity">();
  const propertyId = createSafeId<"property">();
  await db.insert(properties).values({
    id: propertyId,
    workspaceId,
    name: `File ${propertyId}`,
    content: { type: "file", version: 1 },
    tool: { type: "manual-input", version: 1 },
    status: "fresh",
    kinds: ["document"],
  });
  await db.insert(entities).values({
    id: documentId,
    workspaceId,
    kind: "document",
    name: "Kupní smlouva.docx",
    parentId,
  });
  const versions = files.map((file, index) => ({
    file,
    fieldId: createSafeId<"field">(),
    versionId: createSafeId<"entityVersion">(),
    versionNumber: index + 1,
  }));
  await db.insert(entityVersions).values(
    versions.map(({ versionId, versionNumber }) => ({
      id: versionId,
      entityId: documentId,
      workspaceId,
      versionNumber,
    })),
  );
  await db.insert(fields).values(
    versions.map(({ fieldId, file, versionId, versionNumber }) => ({
      id: fieldId,
      entityVersionId: versionId,
      workspaceId,
      propertyId,
      content: {
        type: "file" as const,
        version: 1 as const,
        ...file,
        fileName: `Kupní smlouva v${String(versionNumber)}.docx`,
        mimeType: DOCX_MIME_TYPE,
        sizeBytes: 8,
        encrypted: false,
        sha256Hex: "a".repeat(64),
      },
    })),
  );
  const current = versions.at(-1) ?? panic("A document needs a version");
  await db
    .update(entities)
    .set({ currentVersionId: current.versionId })
    .where(eq(entities.id, documentId));
  return { ...current, documentId, propertyId };
};

const newFile = () => ({
  id: createSafeId<"userFile">(),
  pdfFileId: createSafeId<"userFile">(),
  thumbnailFileId: createSafeId<"userFile">(),
});

/** Where the original, its PDF and its thumbnail are stored. */
const storageKeys = (
  { organizationId, workspaceId }: Matter,
  { id, pdfFileId, thumbnailFileId }: ReturnType<typeof newFile>,
) =>
  [`${id}.docx`, `${pdfFileId}.pdf`, `${thumbnailFileId}.webp`].map(
    (name) => `${organizationId}/${workspaceId}/${name}`,
  );

const recordOcrRuns = async (
  { organizationId, workspaceId }: Matter,
  document: Awaited<ReturnType<typeof storeDocument>>,
  { count, status }: { count: number; status: "succeeded" | "running" },
) => {
  const ids = Array.from({ length: count }, () =>
    createSafeId<"documentProcessingRun">(),
  );
  await db.insert(documentProcessingRuns).values(
    ids.map((id, index) => ({
      id,
      organizationId,
      workspaceId,
      entityId: document.documentId,
      entityVersionId: document.versionId,
      fieldId: document.fieldId,
      sourceFileId: document.file.id,
      sourceSha256Hex: index.toString(16).padStart(64, "0"),
      kind: "ocr" as const,
      requestSource: "manual" as const,
      status,
    })),
  );
  return ids;
};

describe("stored files of a deleted document", () => {
  test("every version's files, room files and OCR output are handed to cleanup after the rows are gone", async () => {
    const matter = await seedFolders();
    const [first, second] = [newFile(), newFile()];
    const document = await storeDocument(matter, {
      parentId: matter.suggested,
      files: [first, second],
    });
    const [ocrRunId] = await recordOcrRuns(matter, document, {
      count: 1,
      status: "succeeded",
    });
    const room = {
      yjsSnapshotFileId: createSafeId<"userFile">(),
      docxCheckpointFileId: createSafeId<"userFile">(),
    };
    await db.insert(folioCollabRooms).values({
      ...room,
      id: createSafeId<"folioCollabRoom">(),
      workspaceId: matter.workspaceId,
      entityId: document.documentId,
      propertyId: document.propertyId,
      baseVersionId: document.versionId,
      sourceVersionId: document.versionId,
      fileName: "Kupní smlouva.docx",
      seedState: "seeded",
      seedClaimedAt: SEEDED_AT,
      seededAt: SEEDED_AT,
      yjsSnapshotRevision: 1,
      yjsSnapshotSizeBytes: 8,
      yjsSnapshotUpdatedAt: SEEDED_AT,
      docxCheckpointSizeBytes: 8,
      docxCheckpointUpdatedAt: SEEDED_AT,
      lastActivityAt: SEEDED_AT,
    });

    const result = await matter.remove({ entityIds: [matter.suggested] });

    expect(Result.isOk(result)).toBe(true);
    const prefix = `${matter.organizationId}/${matter.workspaceId}`;
    expect(matter.handedOff.flatMap(({ s3Keys }) => s3Keys).toSorted()).toEqual(
      [
        ...storageKeys(matter, first),
        ...storageKeys(matter, second),
        `${prefix}/${room.yjsSnapshotFileId}.bin`,
        `${prefix}/${room.docxCheckpointFileId}.docx`,
        `${prefix}/ocr/${String(ocrRunId)}.pdf`,
      ].toSorted(),
    );
    const { journal } = matter;
    // Saving a room and deleting a version lock the room before its document;
    // the opposite order here could deadlock with them.
    expect(journal.lockOf("entities")).toBeGreaterThan(
      journal.lockOf("folio_collab_rooms"),
    );
    // One transaction deletes, records the files to remove and tells the
    // search index. Storage hears of them only after the commit, and never
    // from the deletion itself.
    expect(journal.history()).toEqual([
      JOURNAL.begin,
      "insert entity_deletion_cleanup_requests",
      "insert entity_deletion_cleanup_requests",
      "insert entity_deletion_cleanup_requests",
      // Kept drafts let go of the document before its rows take them along.
      "update desktop_edit_sessions",
      "delete entities",
      "update workspaces",
      "insert search_projection_repair_queue",
      JOURNAL.commit,
      HANDOFF,
      HANDOFF,
      HANDOFF,
    ]);
    expect(matter.storage.requests).toEqual([]);
    // The record names the file the document showed last.
    expect(
      matter.events.find(({ resourceId }) => resourceId === document.documentId)
        ?.changes,
    ).toEqual({
      deleted: {
        old: {
          kind: "document",
          name: "Kupní smlouva.docx",
          parentId: matter.suggested,
          fileName: "Kupní smlouva v2.docx",
          mimeType: DOCX_MIME_TYPE,
        },
        new: null,
      },
    });
  });

  test("a file another document still uses is kept", async () => {
    const matter = await seedFolders();
    const [shared, own] = [newFile(), newFile()];
    await storeDocument(matter, {
      parentId: matter.suggested,
      files: [shared, own],
    });
    await storeDocument(matter, { parentId: matter.other, files: [shared] });

    const result = await matter.remove({ entityIds: [matter.suggested] });

    expect(Result.isOk(result)).toBe(true);
    expect(matter.handedOff.flatMap(({ s3Keys }) => s3Keys).toSorted()).toEqual(
      storageKeys(matter, own).toSorted(),
    );
  });

  test("a document with more OCR runs than one page holds is still deleted, with every output recorded", async () => {
    const matter = await seedFolders();
    const document = await storeDocument(matter, {
      parentId: matter.suggested,
      files: [newFile()],
    });
    const runIds = await recordOcrRuns(matter, document, {
      count: LIMITS.ocrDerivativeCleanupBatchSize + 1,
      status: "succeeded",
    });

    const result = await matter.remove({ entityIds: [document.documentId] });

    expect(Result.isOk(result)).toBe(true);
    const requests = await db
      .select({ s3Keys: entityDeletionCleanupRequests.s3Keys })
      .from(entityDeletionCleanupRequests)
      .where(eq(entityDeletionCleanupRequests.workspaceId, matter.workspaceId));
    const recorded = new Set(requests.flatMap(({ s3Keys }) => s3Keys));
    expect(
      runIds.filter(
        (id) =>
          !recorded.has(
            `${matter.organizationId}/${matter.workspaceId}/ocr/${id}.pdf`,
          ),
      ),
    ).toEqual([]);
  });

  test("nothing is deleted or handed to cleanup while OCR reads the document", async () => {
    const matter = await seedFolders();
    const document = await storeDocument(matter, {
      parentId: matter.suggested,
      files: [newFile()],
    });
    await recordOcrRuns(matter, document, { count: 1, status: "running" });

    const result = await matter.remove({
      entityIds: [matter.other, document.documentId],
    });

    expect(Result.isError(result) && result.error).toMatchObject({
      status: 409,
      message: "Wait for document processing to finish before deleting",
    });
    expect([...(await matter.remaining()).keys()].toSorted()).toEqual(
      [matter.suggested, matter.other, document.documentId].toSorted(),
    );
    expect(matter.handedOff).toEqual([]);
    expect(matter.events).toEqual([]);
  });

  const refusals: {
    name: string;
    refusal: { status: number; code?: string; message?: string };
    arrange: (matter: Matter, documentId: SafeId<"entity">) => Promise<unknown>;
  }[] = [
    {
      name: "a document in the folder is on legal hold",
      refusal: { status: 409, code: "legal_hold_active" },
      arrange: async ({ organizationId }, entityId) =>
        await db.insert(legalHolds).values({
          id: createSafeId<"legalHold">(),
          organizationId,
          scopeType: "entity",
          entityId,
          reason: "Litigation",
          placedBy: "counsel",
        }),
    },
    {
      name: "the matter is on legal hold",
      refusal: { status: 409, code: "legal_hold_active" },
      arrange: async ({ organizationId, workspaceId }) =>
        await db.insert(legalHolds).values({
          id: createSafeId<"legalHold">(),
          organizationId,
          scopeType: "matter",
          workspaceId,
          reason: "Litigation",
          placedBy: "counsel",
        }),
    },
    {
      name: "the matter is archived",
      refusal: { status: 409, message: "Workspace is not active" },
      arrange: async ({ workspaceId }) =>
        await db
          .update(workspaces)
          .set({ status: "archived" })
          .where(eq(workspaces.id, workspaceId)),
    },
    {
      name: "a document in the folder is read-only",
      refusal: { status: 409, message: "Entity is read-only" },
      arrange: async (_matter, documentId) =>
        await db
          .update(entities)
          .set({ readOnly: true })
          .where(eq(entities.id, documentId)),
    },
  ];

  test.each(refusals)(
    "nothing is deleted while $name",
    async ({ arrange, refusal }) => {
      const matter = await seedFolders();
      const { documentId } = await storeDocument(matter, {
        parentId: matter.suggested,
        files: [newFile()],
      });
      await arrange(matter, documentId);

      const result = await matter.remove({ entityIds: [matter.suggested] });

      expect(Result.isError(result) && result.error).toMatchObject(refusal);
      expect([...(await matter.remaining()).keys()].toSorted()).toEqual(
        [matter.suggested, matter.other, documentId].toSorted(),
      );
      expect(matter.handedOff).toEqual([]);
      expect(matter.events).toEqual([]);
    },
  );

  test("one unknown document refuses the whole selection", async () => {
    const matter = await seedFolders();

    const result = await matter.remove({
      entityIds: [matter.suggested, createSafeId<"entity">()],
    });

    expect(Result.isError(result) && result.error).toMatchObject({
      code: "entity_not_found",
      status: 404,
    });
    expect((await matter.remaining()).size).toBe(2);
  });
});
