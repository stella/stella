import { Result } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { createTestClock } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import {
  bufferObjectCleanupIntents,
  desktopEditSessions,
  entities,
  folioCollabRooms,
  legalHolds,
  pendingUploads,
  unsavedDocumentCopies,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { createSafeId } from "@/api/lib/branded-types";
import { reconcileBufferObjectCleanupIntents } from "@/api/lib/buffer-intent-reconciliation";
import { deleteOrganizationFileWithSignal } from "@/api/lib/files/delete-organization-file";
import { unsavedCopyObjectKey } from "@/api/lib/files/unsaved-copy-object-key";
import { tmpUploadKey } from "@/api/lib/uploads/runtime";
import { LegalHoldActiveError } from "@/api/lib/workspaces/legal-holds/errors";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const workerState = createTestState({
  file: import.meta.path,
  config: envBase,
});
const clock = createTestClock();
const ids = createTestIds();
/** A document of the matter that no row below names. */
const heldDocumentId = createSafeId<"entity">();
let db: TestDatabase;
let fake: FakeS3;

workerState.beforeAll(async () => {
  db = await getTestDb();
  await setupRlsTestData(db, ids);
  await db.insert(entities).values({
    id: heldDocumentId,
    workspaceId: ids.wsA1,
    name: "Held",
    kind: "document",
  });
  fake = startFakeS3();
  workerState.setConfig("FEATURE_FILE_USAGE_LIMITS", false);
});

afterAll(async () => {
  fake.stop();
  await releaseTestDb();
});

type FileUsageDb = NonNullable<
  NonNullable<
    Parameters<typeof deleteOrganizationFileWithSignal>[2]
  >["fileUsageDb"]
>;

const erase = async (key: string, signal = new AbortController().signal) =>
  await deleteOrganizationFileWithSignal(key, signal, {
    fileUsageDb: asTestRaw<FileUsageDb>(db),
  });

const stored = (key: string) => fake.objects.has(`${envBase.S3_BUCKET}/${key}`);

const objectKey = (fileId: string, extension: string) =>
  `${ids.orgA}/${ids.wsA1}/${fileId}.${extension}`;

const room = async () => {
  const yjsSnapshotFileId = createSafeId<"userFile">();
  const docxCheckpointFileId = createSafeId<"userFile">();
  const id = createSafeId<"folioCollabRoom">();
  await db.insert(folioCollabRooms).values({
    id,
    workspaceId: ids.wsA1,
    entityId: ids.entityA1,
    propertyId: ids.filePropertyA1,
    baseVersionId: ids.entityVersionA1,
    sourceVersionId: ids.entityVersionA1,
    fileName: "Lease",
    yjsSnapshotFileId,
    docxCheckpointFileId,
  });
  return {
    docxCheckpointFileId,
    yjsSnapshotFileId,
    forget: async () => {
      await db.delete(folioCollabRooms).where(eq(folioCollabRooms.id, id));
    },
  };
};

const upload = async (
  values: Pick<typeof pendingUploads.$inferInsert, "status"> & {
    reservedFileId?: string;
  },
) => {
  const id = createSafeId<"pendingUpload">();
  const { reservedFileId, status } = values;
  await db.insert(pendingUploads).values({
    id,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    userId: ids.userA1,
    purpose: "entity_version",
    purposeData: {
      type: "entity_version",
      entityId: ids.entityA1,
      ...(reservedFileId === undefined ? {} : { reservedFileId }),
    },
    declaredName: "Lease",
    declaredMime: "application/pdf",
    declaredSize: 10,
    declaredSha256: "a".repeat(64),
    status,
    expiresAt: new Date(clock.now()),
  });
  return {
    id,
    forget: async () => {
      await db.delete(pendingUploads).where(eq(pendingUploads.id, id));
    },
  };
};

const intent = async (key: string) => {
  const id = createSafeId<"pendingUpload">();
  await db.insert(bufferObjectCleanupIntents).values({
    id,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    objectKey: key,
    status: "orphaned",
  });
  return {
    id,
    forget: async () => {
      await db
        .delete(bufferObjectCleanupIntents)
        .where(eq(bufferObjectCleanupIntents.id, id));
    },
  };
};

type Named = { key: string; forget: () => Promise<void> };

/** Each kind of row that names an object of the matter. */
const NAMED_OBJECTS: [name: string, name: () => Promise<Named>][] = [
  [
    "a room's current snapshot",
    async () => {
      const { forget, yjsSnapshotFileId } = await room();
      return { forget, key: objectKey(yjsSnapshotFileId, "bin") };
    },
  ],
  [
    "a room's checkpoint",
    async () => {
      const { docxCheckpointFileId, forget } = await room();
      return { forget, key: objectKey(docxCheckpointFileId, "docx") };
    },
  ],
  [
    "a room's retired snapshot",
    async () => {
      const key = objectKey(Bun.randomUUIDv7(), "bin");
      return { ...(await intent(key)), key };
    },
  ],
  [
    "a desktop edit's checkpoint",
    async () => {
      const id = createSafeId<"desktopEditSession">();
      const checkpointFileId = createSafeId<"userFile">();
      await db.insert(desktopEditSessions).values({
        id,
        workspaceId: ids.wsA1,
        entityId: ids.entityA1,
        propertyId: ids.filePropertyA1,
        baseVersionId: ids.entityVersionA1,
        createdBy: ids.userA1,
        fileName: "Lease",
        fileType: "docx",
        checkpointFileId,
        sessionTokenHash: Bun.randomUUIDv7(),
        tokenExpiresAt: new Date(clock.now()),
        status: "expired",
      });
      return {
        key: objectKey(checkpointFileId, "docx"),
        forget: async () => {
          await db
            .delete(desktopEditSessions)
            .where(eq(desktopEditSessions.id, id));
        },
      };
    },
  ],
  [
    "a person's unsaved copy",
    async () => {
      const id = createSafeId<"unsavedDocumentCopy">();
      const fileId = createSafeId<"userFile">();
      await db.insert(unsavedDocumentCopies).values({
        id,
        workspaceId: ids.wsA1,
        entityId: ids.entityA1,
        sessionId: createSafeId<"desktopEditSession">(),
        propertyId: createSafeId<"property">(),
        createdBy: ids.userA1,
        fileName: "Lease",
        revision: 1,
        format: "docx",
        fileId,
        sizeBytes: 1,
        sha256Hex: "a".repeat(64),
      });
      return {
        key: unsavedCopyObjectKey({
          organizationId: ids.orgA,
          workspaceId: ids.wsA1,
          fileId,
          format: "docx",
        }),
        forget: async () => {
          await db
            .delete(unsavedDocumentCopies)
            .where(eq(unsavedDocumentCopies.id, id));
        },
      };
    },
  ],
  [
    "an upload's staged file",
    async () => {
      const { forget, id } = await upload({ status: "failed" });
      return {
        forget,
        key: tmpUploadKey({
          organizationId: ids.orgA,
          workspaceId: ids.wsA1,
          uploadId: id,
        }),
      };
    },
  ],
  [
    "an upload's reserved file",
    async () => {
      const reservedFileId = Bun.randomUUIDv7();
      const { forget } = await upload({ status: "scanning", reservedFileId });
      return { forget, key: objectKey(reservedFileId, "pdf") };
    },
  ],
];

/** Holds one document of the matter while `run` runs. */
const whileHeld = async (run: () => Promise<void>) => {
  const id = createSafeId<"legalHold">();
  await db.insert(legalHolds).values({
    id,
    organizationId: ids.orgA,
    scopeType: "entity",
    entityId: heldDocumentId,
    placedBy: ids.userA1,
    reason: "Preserve matter evidence",
  });
  try {
    await run();
  } finally {
    await db.delete(legalHolds).where(eq(legalHolds.id, id));
  }
};

describe("an object that a row of a held matter names", () => {
  test.each(NAMED_OBJECTS)(
    "%s stays while any hold is on the matter, and goes after it",
    async (_, name) => {
      const { forget, key } = await name();
      fake.put(envBase.S3_BUCKET, key, "content");
      try {
        await whileHeld(async () => {
          const refused = await erase(key);
          expect(Result.isError(refused) && refused.error).toBeInstanceOf(
            LegalHoldActiveError,
          );
          expect(stored(key)).toBe(true);
        });
        expect(Result.isOk(await erase(key))).toBe(true);
        expect(stored(key)).toBe(false);
      } finally {
        await forget();
      }
    },
  );

  test("an object no row names goes while another document is held", async () => {
    const key = objectKey(Bun.randomUUIDv7(), "pdf");
    fake.put(envBase.S3_BUCKET, key, "content");
    await whileHeld(async () => {
      expect(Result.isOk(await erase(key))).toBe(true);
    });
    expect(stored(key)).toBe(false);
  });

  test("a finalized upload no longer names its staged file", async () => {
    const { forget, id } = await upload({ status: "finalized" });
    const key = tmpUploadKey({
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      uploadId: id,
    });
    fake.put(envBase.S3_BUCKET, key, "content");
    try {
      await whileHeld(async () => {
        expect(Result.isOk(await erase(key))).toBe(true);
      });
      expect(stored(key)).toBe(false);
    } finally {
      await forget();
    }
  });

  test("the cleanup of a retired snapshot runs again after the hold ends", async () => {
    const key = objectKey(Bun.randomUUIDv7(), "bin");
    const { forget, id } = await intent(key);
    fake.put(envBase.S3_BUCKET, key, "content");
    const reconcile = async () => {
      await db
        .update(bufferObjectCleanupIntents)
        .set({ nextAttemptAt: new Date(0) })
        .where(eq(bufferObjectCleanupIntents.id, id));
      await reconcileBufferObjectCleanupIntents({
        safeDb: asTestRaw<
          Parameters<typeof reconcileBufferObjectCleanupIntents>[0]["safeDb"]
        >(async (run: (tx: unknown) => Promise<unknown>) =>
          Result.ok(await db.transaction(async (tx) => await run(tx))),
        ),
        limit: 100,
        deleteObject: erase,
      });
    };
    const left = async () =>
      await db.$count(
        bufferObjectCleanupIntents,
        eq(bufferObjectCleanupIntents.id, id),
      );
    try {
      await whileHeld(async () => {
        await reconcile();
        expect(stored(key)).toBe(true);
        expect(await left()).toBe(1);
      });
      await reconcile();
      expect(stored(key)).toBe(false);
      expect(await left()).toBe(0);
    } finally {
      await forget();
    }
  });
});
