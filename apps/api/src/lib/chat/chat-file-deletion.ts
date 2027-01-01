import { panic } from "better-result";
import { and, eq, inArray, not } from "drizzle-orm";

import type { Transaction } from "@/api/db/root";
import { entityDeletionCleanupRequests, userFiles } from "@/api/db/schema";
import { captureError } from "@/api/lib/analytics/capture";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { requireChatThreadRow } from "@/api/lib/db/aggregate-lock";
import { handoffCommittedEntityDeletionCleanupBatch } from "@/api/lib/entity-deletion-cleanup-handoff";
import { enqueueEntityDeletionCleanup } from "@/api/lib/entity-deletion-cleanup-queue";
import { createUserFileThumbnailKey, type FileKey } from "@/api/lib/file-key";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import {
  requireLegalHoldFence,
  requireNoHold,
  userFileHeld,
} from "@/api/lib/workspaces/legal-holds/holds";

/** What deleting a chat file reads of it. */
export const CHAT_FILE_TO_DELETE_COLUMNS = {
  id: userFiles.id,
  s3Key: userFiles.s3Key,
  threadId: userFiles.threadId,
  thumbnailFileId: userFiles.thumbnailFileId,
  userId: userFiles.userId,
} as const;

type ChatFileToDelete = Pick<
  typeof userFiles.$inferSelect,
  keyof typeof CHAT_FILE_TO_DELETE_COLUMNS
>;

type FilesOfChat = {
  files: readonly ChatFileToDelete[];
  organizationId: SafeId<"organization">;
  threadId: SafeId<"chatThread">;
  workspaceId: SafeId<"workspace"> | null;
};

type DeleteFilesOfChatsOptions = {
  chats: readonly FilesOfChat[];
  recordAuditEvent: AuditRecorder;
  tx: Transaction;
};

const objectKeysOf = ({ files, organizationId }: FilesOfChat): FileKey[] =>
  files
    .flatMap((file) =>
      file.thumbnailFileId
        ? [
            file.s3Key,
            createUserFileThumbnailKey({
              sourceKey: file.s3Key,
              thumbnailFileId: file.thumbnailFileId,
              organizationId,
              uploaderUserId: brandPersistedUserId(file.userId),
            }),
          ]
        : [file.s3Key],
    )
    .filter((key) => key !== null);

/**
 * Delete files of chats no legal hold retains, whoever added them: their rows,
 * and for each chat a durable instruction to remove the stored objects, which
 * the answer names for `handOffChatFileCleanup`. The caller holds the
 * organizations' hold fences and the chats' rows, and has read under them that
 * no hold retains the chats.
 */
export const deleteFilesOfChatsOnTx = async ({
  chats,
  recordAuditEvent,
  tx,
}: DeleteFilesOfChatsOptions): Promise<
  SafeId<"entityDeletionCleanupRequest">[]
> => {
  const withFiles = chats.filter(({ files }) => files.length > 0);
  if (withFiles.length === 0) {
    return [];
  }
  for (const chat of withFiles) {
    requireLegalHoldFence(tx, chat.organizationId);
    requireChatThreadRow(tx, chat.threadId);
  }
  const requests = withFiles.map((chat) => ({
    id: createSafeId<"entityDeletionCleanupRequest">(),
    organizationId: chat.organizationId,
    workspaceId: chat.workspaceId,
    s3Keys: objectKeysOf(chat),
  }));
  await tx.insert(entityDeletionCleanupRequests).values(requests);
  const ids = withFiles.flatMap(({ files }) => files.map(({ id }) => id));
  const deleted = await tx
    .delete(userFiles)
    .where(and(inArray(userFiles.id, ids), not(userFileHeld)))
    .returning({ id: userFiles.id });
  if (deleted.length !== ids.length) {
    panic("Every file to delete is there, and no hold retains it");
  }
  await recordAuditEvent(
    tx,
    withFiles.flatMap((chat) =>
      chat.files.map(({ id, s3Key }) => ({
        action: AUDIT_ACTION.DELETE,
        resourceType: AUDIT_RESOURCE_TYPE.CHAT_FILE,
        resourceId: id,
        workspaceId: chat.workspaceId,
        metadata: { threadId: chat.threadId, s3Key },
      })),
    ),
  );
  return requests.map(({ id }) => id);
};

/**
 * What `deleteChatFilesOnTx` did: deleted the files, with the cleanup to hand
 * to its worker after commit (`handOffChatFileCleanup`), or nothing, because
 * a legal hold keeps the thread's files.
 */
type ChatFilesDeletion =
  | {
      type: "deleted";
      cleanup: SafeId<"entityDeletionCleanupRequest">[];
    }
  | { type: "held" };

type DeleteChatFilesOptions = {
  fileIds: readonly SafeId<"userFile">[];
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
};

/**
 * Delete chat files `fileIds` of the member's thread in `tx`: their rows, and
 * a durable instruction to remove their stored objects. Under a legal hold on
 * the thread the files stay with it. The caller holds the thread's row.
 */
export const deleteChatFilesOnTx = async ({
  fileIds,
  organizationId,
  recordAuditEvent,
  threadId,
  tx,
  userId,
  workspaceId,
}: DeleteChatFilesOptions): Promise<ChatFilesDeletion> => {
  if (fileIds.length === 0) {
    return { type: "deleted", cleanup: [] };
  }
  requireChatThreadRow(tx, threadId);
  const hold = await requireNoHold({
    tx,
    organizationId,
    target: { type: "thread", threadId },
  });
  if (hold.isErr()) {
    return { type: "held" };
  }
  const files = await tx
    .select(CHAT_FILE_TO_DELETE_COLUMNS)
    .from(userFiles)
    .where(
      and(
        inArray(userFiles.id, [...fileIds]),
        eq(userFiles.threadId, threadId),
        eq(userFiles.userId, userId),
      ),
    );
  const cleanup = await deleteFilesOfChatsOnTx({
    chats: [{ files, organizationId, threadId, workspaceId }],
    recordAuditEvent,
    tx,
  });
  return { type: "deleted", cleanup };
};

/** Hand the committed cleanup of deleted chat files to its worker. */
export const handOffChatFileCleanup = async (
  requestIds: readonly SafeId<"entityDeletionCleanupRequest">[],
): Promise<void> => {
  await handoffCommittedEntityDeletionCleanupBatch({
    captureDeliveryError: captureError,
    enqueueCleanup: enqueueEntityDeletionCleanup,
    requestIds: [...requestIds],
  });
};
