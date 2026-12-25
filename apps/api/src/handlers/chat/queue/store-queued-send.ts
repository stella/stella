import { panic, Result } from "better-result";
import { eq } from "drizzle-orm";

import {
  CHAT_QUEUE_ERROR_CODE,
  CHAT_QUEUE_HOLD_REASON,
  CHAT_QUEUE_PER_SENDER_LIMIT,
} from "@stll/api-contract/chat-queue";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { chatQueuedMessages } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  memberMessageRefusal,
  refuseChatTurn,
} from "@/api/handlers/chat/chat-message-persistence";
import type { QueuedChatSend } from "@/api/handlers/chat/chat-schema";
import {
  type ChatQueueHold,
  type ChatQueueItem,
  enqueueChatMessageOnTx,
  type EnqueueOutcome,
  lockQueueThreadOnTx,
  readChatQueueHoldOnTx,
} from "@/api/handlers/chat/queue/chat-queue-store";
import {
  chatThreadNotFound,
  notQueuedMessageSender,
  queuedMessageSent,
} from "@/api/handlers/chat/queue/shared";
import {
  applySendThreadSettingsOnTx,
  type SendThreadSettings,
} from "@/api/handlers/chat/send-thread-settings";
import { QUEUE_READING_ROLES } from "@/api/handlers/chat/thread-shares/reader-view";
import {
  deleteUploadedChatFiles,
  type UploadedChatFile,
} from "@/api/handlers/chat/upload-files";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { announceChatQueueChange } from "@/api/lib/chat/chat-queue-announcement";
import { ringChatQueue } from "@/api/lib/chat/chat-queue-doorbell";
import { lockMemberAccessRow } from "@/api/lib/db/aggregate-lock";
import {
  holdChatQueueOnTx,
  readActiveChatTurnStatusOnTx,
} from "@/api/lib/db/chat-queue-gate";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

const queuedFilesCleanupFailed = failureSink({
  event: "chat.queue.cleanup_failed",
  expected: [],
});

export type StoredQueuedSend = {
  item: ChatQueueItem;
  hold: ChatQueueHold | null;
};

type StoreQueuedSendOptions = {
  /**
   * A message the member sent, not queued, that waits for their computer: it
   * is refused where the send would be, and stored with a `computer-away`
   * hold unless something holds the queue already, and with what the send
   * changes of its thread.
   */
  heldSend?: { threadSettings: SendThreadSettings };
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  send: QueuedChatSend;
  threadId: SafeId<"chatThread">;
  /** The files stored for this send; deleted again unless it is queued now. */
  uploadedFiles: readonly UploadedChatFile[];
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
};

/** Why a message the member sent may not wait in the queue, as a send says it. */
const heldSendRefusalOnTx = async ({
  threadId,
  tx,
}: {
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<HandlerError<409> | null> => {
  const activeTurn = await readActiveChatTurnStatusOnTx({ threadId, tx });
  if (activeTurn !== undefined) {
    return activeTurn === "awaiting-user"
      ? memberMessageRefusal("turn-awaiting-member")
      : refuseChatTurn("turn-running");
  }
  if ((await readChatQueueHoldOnTx({ threadId, tx })) !== null) {
    return null;
  }
  const queued = await tx
    .select({ id: chatQueuedMessages.id })
    .from(chatQueuedMessages)
    .where(eq(chatQueuedMessages.threadId, threadId))
    .limit(1);
  return queued.length === 0 ? null : memberMessageRefusal("queued-ahead");
};

const refusalOfEnqueue = (
  outcome: Exclude<EnqueueOutcome, { item: ChatQueueItem }>,
): HandlerError<403 | 409> => {
  switch (outcome.type) {
    case "not-sender":
      return notQueuedMessageSender();
    case "full":
      return new HandlerError({
        status: 409,
        code: CHAT_QUEUE_ERROR_CODE.full,
        message: "This chat already has as many queued messages as it can hold",
      });
    case "sender-full":
      return new HandlerError({
        status: 409,
        code: CHAT_QUEUE_ERROR_CODE.senderFull,
        message: `You already have ${CHAT_QUEUE_PER_SENDER_LIMIT} messages waiting in this chat; send or remove one first`,
      });
    case "sent":
      return queuedMessageSent();
    default:
      outcome satisfies never;
      return panic("Unhandled enqueue outcome");
  }
};

/**
 * Store a member's message in the thread's queue: the one way a message gets
 * there, whether the member queued it or sent it while their computer was
 * away. The queue is rung after the commit, so a thread that is free, or a
 * computer that connected meanwhile, takes the message at once.
 */
export const storeQueuedSend = async ({
  heldSend,
  organizationId,
  recordAuditEvent,
  safeDb,
  send,
  threadId,
  uploadedFiles,
  userId,
  workspaceId,
}: StoreQueuedSendOptions): Promise<
  Result<StoredQueuedSend, HandlerError<403 | 404 | 409> | SafeDbError>
> => {
  const written = await safeDb(async (tx) => {
    // Before the thread lock, as member removal takes it before ending a
    // departing member's work thread by thread: a message is either queued
    // before the removal reads their threads, or finds them gone.
    if (
      (await lockMemberAccessRow({
        tx,
        organizationId,
        userId,
        mode: "share",
      })) === undefined
    ) {
      return Result.err(chatThreadNotFound());
    }
    const thread = await lockQueueThreadOnTx({
      organizationId,
      threadId,
      tx,
      userId,
    });
    if (thread === undefined) {
      return Result.err(chatThreadNotFound());
    }
    const refusal =
      heldSend === undefined
        ? null
        : await heldSendRefusalOnTx({ threadId, tx });
    if (refusal !== null) {
      return Result.err(refusal);
    }
    const enqueued = await enqueueChatMessageOnTx({
      id: send.message.id,
      send,
      senderUserId: userId,
      threadId,
      tx,
      uploadedFileIds: uploadedFiles.map(({ id }) => id),
    });
    switch (enqueued.type) {
      case "queued": {
        if (heldSend !== undefined) {
          await holdChatQueueOnTx({
            hold: { reason: CHAT_QUEUE_HOLD_REASON.computerAway },
            threadId,
            tx,
          });
          await applySendThreadSettingsOnTx({
            recordAuditEvent,
            settings: heldSend.threadSettings,
            threadId,
            tx,
            userId,
            workspaceId: thread.workspaceId,
          });
        }
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.CREATE,
          resourceType: AUDIT_RESOURCE_TYPE.CHAT_MESSAGE,
          resourceId: send.message.id,
          workspaceId: thread.workspaceId,
          metadata: { threadId, queued: true },
        });
        break;
      }
      case "already-queued":
        break;
      case "not-sender":
      case "full":
      case "sender-full":
      case "sent":
        // Nothing was written.
        return Result.ok({ type: "refused" as const, enqueued });
      default:
        enqueued satisfies never;
        return panic("Unhandled enqueue outcome");
    }
    return Result.ok({
      type: "stored" as const,
      created: enqueued.type === "queued",
      item: enqueued.item,
      hold: await readChatQueueHoldOnTx({ threadId, tx }),
    });
  });
  const outcome = written
    .andThen((result) => result)
    .andThen((result) =>
      result.type === "refused"
        ? Result.err(refusalOfEnqueue(result.enqueued))
        : Result.ok(result),
    );
  const created = Result.isOk(outcome) && outcome.value.created;
  // Files stored for a message that was not queued now (already queued,
  // already sent, refused) belong to nothing. After a write that failed they
  // may: the deletion keeps what a queued message names.
  if (!created) {
    const cleaned = await deleteUploadedChatFiles({
      files: uploadedFiles,
      recordAuditEvent,
      safeDb,
      threadId,
      userId,
      workspaceId,
    });
    if (Result.isError(cleaned)) {
      observeFailure(cleaned.error, {
        sink: queuedFilesCleanupFailed,
        ctx: { feature: "chat.queue", threadId },
      });
    }
  }
  if (Result.isError(outcome)) {
    return Result.err(outcome.error);
  }
  const { hold, item } = outcome.value;
  if (created) {
    await announceChatQueueChange({
      organizationId,
      roles: QUEUE_READING_ROLES,
      threadIds: [threadId],
      userId,
    });
    ringChatQueue(threadId);
  }
  return Result.ok({ hold, item });
};
