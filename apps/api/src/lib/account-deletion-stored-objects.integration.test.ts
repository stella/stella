import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, sql, TransactionRollbackError } from "drizzle-orm";
import type { PgInsertValue, PgTable } from "drizzle-orm/pg-core";

import { createTestClock } from "@stll/test-kit";

import {
  bufferObjectCleanupIntents,
  desktopEditSessions,
  fileComparisonUploads,
  pendingUploads,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  deleteDesktopEditSessionsAndHandoffs,
  deleteFileComparisonUploads,
  deletePendingUploads,
} from "@/api/lib/account-deletion-steps";
import { createSafeId } from "@/api/lib/branded-types";
import { pendingUploadS3KeysForDeletion } from "@/api/lib/pending-upload-keys";
import { fileComparisonObjectKey } from "@/api/lib/uploads/file-comparison/uploads";
import { shareLegalHoldFences } from "@/api/lib/workspaces/legal-holds/holds";
import { actBeforeStatement } from "@/api/tests/helpers/act-before-statement";
import { deletesFrom } from "@/api/tests/helpers/intercept-client";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const ids = createTestIds();
const userId = ids.userA1;
let database: TestDatabase;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
  await setupRlsTestData(database, ids);
}, 30_000);

afterAll(async () => {
  await releaseTestDb();
});

type LateRow = {
  table: PgTable;
  /** Writes the row another connection commits meanwhile. */
  land: (connection: TestDatabase) => Promise<unknown>;
};

/**
 * Runs `use` in a transaction that is rolled back, with a row landing after
 * every read ahead of the delete from `table` and right before that delete.
 */
const inTransaction = async (
  { land, table }: LateRow,
  use: (tx: Transaction) => Promise<void>,
) => {
  const raced = actBeforeStatement(database, {
    matches: deletesFrom(table),
    act: land,
  });
  await raced.database
    .transaction(async (tx) => {
      await use(testTransaction(tx));
      tx.rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof TransactionRollbackError)) {
        throw error;
      }
    });
  expect(raced.acted()).toBe(true);
};

const clock = createTestClock();

const desktopSession = (
  values: Pick<
    typeof desktopEditSessions.$inferInsert,
    "checkpointUpdatedAt" | "fileType"
  > &
    Pick<PgInsertValue<typeof desktopEditSessions>, "closedAt">,
) => ({
  id: createSafeId<"desktopEditSession">(),
  workspaceId: ids.wsA1,
  entityId: ids.entityA1,
  propertyId: ids.filePropertyA1,
  baseVersionId: ids.entityVersionA1,
  createdBy: userId,
  fileName: "Lease",
  checkpointFileId: createSafeId<"userFile">(),
  sessionTokenHash: Bun.randomUUIDv7(),
  tokenExpiresAt: new Date(clock.now()),
  status: "expired" as const,
  ...values,
});

const pendingUpload = (
  values: Pick<
    typeof pendingUploads.$inferInsert,
    "declaredMime" | "purpose" | "purposeData" | "status"
  >,
) => ({
  id: createSafeId<"pendingUpload">(),
  organizationId: ids.orgA,
  workspaceId: ids.wsA1,
  userId,
  declaredName: "Lease",
  declaredSize: 10,
  declaredSha256: "a".repeat(64),
  expiresAt: new Date(clock.now()),
  ...values,
});

const versionUpload = (
  status: "scanning" | "failed" | "finalized",
  reservedFileId: string = Bun.randomUUIDv7(),
) =>
  pendingUpload({
    declaredMime: "application/pdf",
    purpose: "entity_version",
    purposeData: {
      type: "entity_version",
      entityId: ids.entityA1,
      reservedFileId,
    },
    status,
  });

const comparisonUpload = () => ({
  id: createSafeId<"fileComparisonUpload">(),
  organizationId: ids.orgA,
  userId,
  kind: "input" as const,
  declaredName: "Draft.docx",
  declaredSize: 10,
  declaredSha256: "a".repeat(64),
  expiresAt: new Date(clock.now()),
});

describe("account deletion queues the objects of every row it deletes", () => {
  test("desktop edit checkpoints, each under its file type", async () => {
    const updatedAt = { checkpointUpdatedAt: new Date(clock.now()) };
    const kept = [
      desktopSession({ fileType: "docx", ...updatedAt }),
      desktopSession({ fileType: "xlsx", ...updatedAt }),
      // Its row names no checkpoint, but the object is still retained.
      desktopSession({ fileType: "pptx", closedAt: sql`now()` }),
      // A kept draft goes at once too, its document deleted or not.
      {
        ...desktopSession({
          fileType: "docx",
          closedAt: sql`now()`,
          ...updatedAt,
        }),
        entityId: null,
        baseVersionId: null,
        status: "revoked" as const,
        closeReason: "document_deleted" as const,
      },
    ];
    const without = desktopSession({ fileType: "docx" });
    const late = desktopSession({ fileType: "docx", ...updatedAt });
    const s3KeysToDelete: string[] = [];
    const landed = {
      table: desktopEditSessions,
      land: async (connection: TestDatabase) =>
        await connection.insert(desktopEditSessions).values(late),
    };
    await inTransaction(landed, async (tx) => {
      await tx.insert(desktopEditSessions).values([...kept, without]);
      await shareLegalHoldFences({ tx, organizationIds: [ids.orgA] });
      await deleteDesktopEditSessionsAndHandoffs({
        tx,
        currentUserId: userId,
        s3KeysToDelete,
      });
      expect(
        await tx
          .select({ id: desktopEditSessions.id })
          .from(desktopEditSessions)
          .where(eq(desktopEditSessions.createdBy, userId)),
      ).toEqual([]);
    });
    expect(s3KeysToDelete).toEqual(
      expect.arrayContaining(
        [...kept, late].map(
          ({ checkpointFileId, fileType }) =>
            `${ids.orgA}/${ids.wsA1}/${checkpointFileId}.${fileType}`,
        ),
      ),
    );
    expect(s3KeysToDelete.join("\n")).not.toContain(without.checkpointFileId);
  });

  test("unfinished uploads, whose writers' objects stay recoverable, and no finalized one's", async () => {
    const scanningFileId = Bun.randomUUIDv7();
    const lateFileId = Bun.randomUUIDv7();
    const scanning = versionUpload("scanning", scanningFileId);
    const finalized = versionUpload("finalized");
    const presigned = pendingUpload({
      declaredMime: "application/zip",
      purpose: "agent_skill",
      purposeData: { type: "agent_skill", scope: "private" },
    });
    const late = versionUpload("scanning", lateFileId);
    const reservedKey = (fileId: string) =>
      `${ids.orgA}/${ids.wsA1}/${fileId}.pdf`;
    const s3KeysToDelete: string[] = [];
    const landed = {
      table: pendingUploads,
      land: async (connection: TestDatabase) =>
        await connection.insert(pendingUploads).values(late),
    };
    await inTransaction(landed, async (tx) => {
      await tx.insert(pendingUploads).values([scanning, finalized, presigned]);
      await shareLegalHoldFences({ tx, organizationIds: [ids.orgA] });
      await deletePendingUploads({
        tx,
        currentUserId: userId,
        s3KeysToDelete,
      });
      expect(
        await tx
          .select({ id: pendingUploads.id })
          .from(pendingUploads)
          .where(eq(pendingUploads.userId, userId)),
      ).toEqual([]);
      const intents = await tx
        .select({
          id: bufferObjectCleanupIntents.id,
          objectKey: bufferObjectCleanupIntents.objectKey,
        })
        .from(bufferObjectCleanupIntents)
        .where(eq(bufferObjectCleanupIntents.workspaceId, ids.wsA1));
      // The presigned upload reserved no file, so nothing is named for it.
      const recoverable: unknown[] = [
        { id: scanning.id, objectKey: reservedKey(scanningFileId) },
        { id: late.id, objectKey: reservedKey(lateFileId) },
      ];
      expect(intents).toHaveLength(recoverable.length);
      expect(intents).toEqual(expect.arrayContaining(recoverable));
    });
    expect(s3KeysToDelete).toEqual(
      expect.arrayContaining([
        reservedKey(scanningFileId),
        reservedKey(lateFileId),
        ...[scanning, presigned, late].flatMap(pendingUploadS3KeysForDeletion),
      ]),
    );
    expect(s3KeysToDelete.filter((key) => key.endsWith(".zip"))).toEqual([]);
    for (const key of pendingUploadS3KeysForDeletion(finalized)) {
      expect(s3KeysToDelete).not.toContain(key);
    }
  });

  test("files staged for a comparison", async () => {
    const staged = comparisonUpload();
    const late = comparisonUpload();
    const s3KeysToDelete: string[] = [];
    const landed = {
      table: fileComparisonUploads,
      land: async (connection: TestDatabase) =>
        await connection.insert(fileComparisonUploads).values(late),
    };
    await inTransaction(landed, async (tx) => {
      await tx.insert(fileComparisonUploads).values(staged);
      await deleteFileComparisonUploads({
        tx,
        currentUserId: userId,
        s3KeysToDelete,
      });
      expect(
        await tx
          .select({ id: fileComparisonUploads.id })
          .from(fileComparisonUploads)
          .where(eq(fileComparisonUploads.userId, userId)),
      ).toEqual([]);
    });
    expect(s3KeysToDelete).toEqual(
      expect.arrayContaining(
        [staged, late].map(({ id }) =>
          fileComparisonObjectKey({ organizationId: ids.orgA, uploadId: id }),
        ),
      ),
    );
  });
});
