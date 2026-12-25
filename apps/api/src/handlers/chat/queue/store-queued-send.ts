import { panic, Result } from "better-result";

import {
  CHAT_QUEUE_ERROR_CODE,
  CHAT_QUEUE_HOLD_REASON,
  CHAT_QUEUE_PER_SENDER_LIMIT,
} from "@stll/api-contract/chat-queue";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import {
  memberMessageRefusal,
  refuseChatTurn,
} from "@/api/handlers/chat/chat-message-persistence";
import type { QueuedChatSend } from "@/api/handlers/chat/chat-schema";
import { canAcceptChatTurnOnTx } from "@/api/handlers/chat/chat-turn-persistence";
import {
  type ChatQueueHold,
  type ChatQueueItem,
  checkEnqueueOnTx,
  type EnqueueRefusal,
  insertQueuedChatMessageOnTx,
  lockQueueThreadOnTx,
  moveQueuedChatMessageOnTx,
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
import { withChatRunPings } from "@/api/lib/chat/chat-run-pings";
import { lockMemberAccessRow } from "@/api/lib/db/aggregate-lock";
import {
  admitMemberMessageOnTx,
  holdChatQueueOnTx,
  type MemberMessageAdmission,
  readFirstExpiredQueuedMessageOnTx,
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
   * is admitted or refused as the send would be, and stored under a
   * `computer-away` hold with what the send changes of its thread.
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

/**
 * Admit a message the member sent and let it wait for their computer. It does
 * to the queue what its turn would (`admitMemberMessageOnTx`): it goes ahead
 * of messages that wait for the member's click, since their time is up, and
 * after those that still go out by themselves, which wait on with it. A
 * refusal leaves the queue as it is.
 */
const admitAndHoldSendOnTx = async (
  message: Parameters<typeof insertQueuedChatMessageOnTx>[0],
): Promise<
  | { type: "stored"; item: ChatQueueItem }
  | {
      type: "not-admitted";
      admission: Exclude<MemberMessageAdmission, "admitted">;
    }
> => {
  const { id, threadId, tx } = message;
  const admission = await admitMemberMessageOnTx({
    messageId: id,
    threadId,
    tx,
  });
  if (admission !== "admitted") {
    return { type: "not-admitted", admission };
  }
  const expired = await readFirstExpiredQueuedMessageOnTx({ threadId, tx });
  const item = await insertQueuedChatMessageOnTx(message);
  if (expired !== null) {
    await moveQueuedChatMessageOnTx({
      beforeId: expired.id,
      id,
      threadId,
      tx,
    });
  }
  await holdChatQueueOnTx({
    hold: { reason: CHAT_QUEUE_HOLD_REASON.computerAway },
    threadId,
    tx,
  });
  return {
    type: "stored",
    item: expired === null ? item : { ...item, position: expired.position },
  };
};

const refusalOfEnqueue = (
  outcome: Exclude<EnqueueRefusal, { item: ChatQueueItem }>,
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
  const written = await withChatRunPings(
    async (pings) =>
      await safeDb(async (tx) => {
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
        // As before a turn starts: one whose lease lapsed ends here.
        if (
          heldSend !== undefined &&
          !(await canAcceptChatTurnOnTx({ pings, threadId, tx }))
        ) {
          return Result.ok({ type: "turn-running" as const });
        }
        const message = {
          id: send.message.id,
          send,
          senderUserId: userId,
          threadId,
          tx,
          uploadedFileIds: uploadedFiles.map((file) => file.id),
        };
        const checked = await checkEnqueueOnTx(message);
        if (checked.type === "already-queued") {
          return Result.ok({
            type: "stored" as const,
            created: false,
            item: checked.item,
            hold: await readChatQueueHoldOnTx({ threadId, tx }),
          });
        }
        if (checked.type !== "free") {
          return Result.ok({ type: "refused" as const, refusal: checked });
        }
        const queued = { ...message, position: checked.position };
        const stored =
          heldSend === undefined
            ? ({
                type: "stored",
                item: await insertQueuedChatMessageOnTx(queued),
              } as const)
            : await admitAndHoldSendOnTx(queued);
        if (stored.type === "not-admitted") {
          return Result.ok(stored);
        }
        if (heldSend !== undefined) {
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
        return Result.ok({
          type: "stored" as const,
          created: true,
          item: stored.item,
          hold: await readChatQueueHoldOnTx({ threadId, tx }),
        });
      }),
  );
  const outcome = written
    .andThen((result) => result)
    .andThen((result) => {
      switch (result.type) {
        case "stored":
          return Result.ok(result);
        case "turn-running":
          return Result.err(refuseChatTurn("turn-running"));
        case "not-admitted":
          return Result.err(memberMessageRefusal(result.admission));
        case "refused":
          return Result.err(refusalOfEnqueue(result.refusal));
        default:
          result satisfies never;
          return panic("Unhandled queued send outcome");
      }
    });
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
