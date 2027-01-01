import { Result } from "better-result";
import { and, eq, notExists } from "drizzle-orm";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import {
  chatKeptQueuedMessages,
  chatMessages,
  chatQueuedMessages,
  chatThreads,
} from "@/api/db/schema";
import type { ChatThreadState } from "@/api/handlers/chat/send-message-thread";
import type { PersistableChatMessage } from "@/api/handlers/chat/types";
import {
  deleteUploadedChatFiles,
  uploadMessageFiles,
} from "@/api/handlers/chat/upload-files";
import type {
  UploadedChatFile,
  UploadMessageFilesError,
} from "@/api/handlers/chat/upload-files";
import { captureError } from "@/api/lib/analytics/capture";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { lockChatThreadWithLegalHoldFence } from "@/api/lib/db/aggregate-lock";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import type { LegalHoldActiveError } from "@/api/lib/workspaces/legal-holds/errors";
import { requireNoHold } from "@/api/lib/workspaces/legal-holds/holds";
import { legalHoldRefusal } from "@/api/lib/workspaces/legal-holds/refusal";

type UploadMessageFilesWithRollbackProps = {
  message: PersistableChatMessage;
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
  threadState: ChatThreadState;
  userId: SafeId<"user">;
};

type UploadMessageFilesWithRollbackResult = Result<
  {
    message: PersistableChatMessage;
    uploadedFiles: UploadedChatFile[];
  },
  UploadMessageFilesError
>;

export const uploadMessageFilesWithRollback = async ({
  message,
  organizationId,
  recordAuditEvent,
  safeDb,
  threadId,
  threadState,
  userId,
}: UploadMessageFilesWithRollbackProps): Promise<UploadMessageFilesWithRollbackResult> => {
  const uploadResult = await uploadMessageFiles({
    message,
    organizationId,
    recordAuditEvent,
    safeDb,
    threadId,
    userId,
    workspaceId: threadState.data.workspaceId,
  });

  if (Result.isOk(uploadResult)) {
    return uploadResult;
  }

  if (threadState.type !== "created") {
    return uploadResult;
  }

  const rollbackResult = await rollbackUnpersistedChatSideEffects({
    organizationId,
    recordAuditEvent,
    safeDb,
    threadId,
    threadState,
    uploadedFiles: [],
    userId,
  });

  if (Result.isOk(rollbackResult)) {
    return Result.err(uploadResult.error);
  }

  captureError(
    uploadResult.error,
    handlerErrorContext(
      "chat.uploadMessageFilesWithRollback.uploadResult_error",
      { threadId },
    ),
  );
  return Result.err(rollbackResult.error);
};

export const rollbackUnpersistedChatSideEffects = async ({
  checkHold = requireNoHold,
  organizationId,
  recordAuditEvent,
  safeDb,
  threadId,
  threadState,
  uploadedFiles,
  userId,
}: {
  checkHold?: typeof requireNoHold;
  /** The session's organization, which owns every thread it created. */
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
  threadState: ChatThreadState;
  uploadedFiles: UploadedChatFile[];
  userId: SafeId<"user">;
}): Promise<
  Result<void, HandlerError<409 | 500> | LegalHoldActiveError | SafeDbError>
> => {
  const fileRollbackResult = await deleteUploadedChatFiles({
    files: uploadedFiles,
    recordAuditEvent,
    safeDb,
    threadId,
    userId,
    workspaceId: threadState.data.workspaceId,
  });
  if (Result.isError(fileRollbackResult)) {
    return fileRollbackResult;
  }

  if (threadState.type !== "created") {
    return Result.ok();
  }

  const threadRollbackResult = await safeDb(async (tx) => {
    // A write whose answer was lost holds this lock until it commits: read
    // after it, the thread's messages and queue include what it stored.
    if (
      !(await lockChatThreadWithLegalHoldFence({
        organizationId,
        threadId,
        tx,
      }))
    ) {
      return Result.ok();
    }
    const hold = await checkHold({
      tx,
      organizationId,
      target: { type: "thread", threadId },
    });
    if (hold.isErr()) {
      return Result.err(legalHoldRefusal(hold.error));
    }
    const deletedThreads = await tx
      .delete(chatThreads)
      .where(
        and(
          eq(chatThreads.id, threadId),
          eq(chatThreads.userId, userId),
          eq(chatThreads.rollbackToken, threadState.rollbackToken),
          notExists(
            tx
              .select({ id: chatMessages.id })
              .from(chatMessages)
              .where(eq(chatMessages.threadId, chatThreads.id)),
          ),
          notExists(
            tx
              .select({ id: chatQueuedMessages.id })
              .from(chatQueuedMessages)
              .where(eq(chatQueuedMessages.threadId, chatThreads.id)),
          ),
          notExists(
            tx
              .select({ id: chatKeptQueuedMessages.id })
              .from(chatKeptQueuedMessages)
              .where(eq(chatKeptQueuedMessages.threadId, chatThreads.id)),
          ),
        ),
      )
      .returning({ id: chatThreads.id });

    if (deletedThreads.length === 0) {
      return Result.ok();
    }

    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.DELETE,
      resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
      resourceId: threadId,
      workspaceId: threadState.data.workspaceId,
      metadata: { reason: "rollback_unpersisted_chat_side_effects" },
    });
    return Result.ok();
  });

  return threadRollbackResult.andThen((result) => result);
};
