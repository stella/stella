import { panic, Result } from "better-result";
import { eq } from "drizzle-orm";

import {
  CHAT_QUEUE_ERROR_CODE,
  CHAT_QUEUE_HOLD_REASON,
  CHAT_QUEUE_PER_SENDER_LIMIT,
} from "@stll/api-contract/chat-queue";
import type { ChatRunPlace } from "@stll/api-contract/chat-run-target";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { chatMessages, chatQueuedMessages } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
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
  type QueueThread,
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
import {
  type ChatRunPings,
  withChatRunPings,
} from "@/api/lib/chat/chat-run-pings";
import {
  admitMemberMessageOnTx,
  holdChatQueueOnTx,
  type MemberMessageAdmission,
} from "@/api/lib/db/chat-queue-gate";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

const queuedFilesCleanupFailed = failureSink({
  event: "chat.queue.cleanup_failed",
  expected: [],
});

type StoredQueuedSend = {
  item: ChatQueueItem;
  hold: ChatQueueHold | null;
};

/**
 * A message the member sent, not queued, that waits for their computer: it is
 * admitted or refused as the send would be, and stored under a `computer-away`
 * hold with what the send changes of its thread.
 */
type HeldSend = {
  /** Where it was accepted to run, which its row keeps. */
  place: ChatRunPlace;
  threadSettings: SendThreadSettings;
};

/**
 * A held send as its row stores it. One that names no target runs where it was
 * accepted to, also once its thread moved: a client that sends no place either
 * (a script) was still told that the message waits for the computer.
 */
const heldSendOf = (
  send: QueuedChatSend,
  { place }: HeldSend,
): QueuedChatSend =>
  send.runTarget === undefined ? { ...send, shownPlace: place } : send;

type StoreQueuedSendOptions = {
  heldSend?: HeldSend;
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
 * to the queue what its turn would (`admitMemberMessageOnTx`) and joins it at
 * the end, waiting with the others. A refusal leaves the queue as it is.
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
  const item = await insertQueuedChatMessageOnTx(message);
  await holdChatQueueOnTx({
    hold: { reason: CHAT_QUEUE_HOLD_REASON.computerAway },
    threadId,
    tx,
  });
  return { type: "stored", item };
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

type QueuedSendOutcome =
  | {
      type: "stored";
      created: boolean;
      item: ChatQueueItem;
      hold: ChatQueueHold | null;
    }
  | { type: "turn-running" }
  | {
      type: "not-admitted";
      admission: Exclude<MemberMessageAdmission, "admitted">;
    }
  | {
      type: "refused";
      refusal: Exclude<EnqueueRefusal, { type: "already-queued" }>;
    };

type StoreQueuedSendOnTxOptions = Pick<
  StoreQueuedSendOptions,
  "recordAuditEvent" | "send" | "threadId" | "uploadedFiles" | "userId"
> & {
  /** Undefined for a message the member queued. */
  heldSend: (HeldSend & { pings: ChatRunPings }) | undefined;
  /** The thread as `lockQueueThreadOnTx` locked it for a send. */
  thread: QueueThread;
  tx: Transaction;
};

/** Whether the locked thread holds no message yet, sent or queued: the next
 *  one decides where the thread runs. */
const isFirstMessageOnTx = async ({
  threadId,
  tx,
}: Pick<StoreQueuedSendOnTxOptions, "threadId" | "tx">): Promise<boolean> => {
  const sent = await tx
    .select({ id: chatMessages.id })
    .from(chatMessages)
    .where(eq(chatMessages.threadId, threadId))
    .limit(1);
  if (sent.length > 0) {
    return false;
  }
  const queued = await tx
    .select({ id: chatQueuedMessages.id })
    .from(chatQueuedMessages)
    .where(eq(chatQueuedMessages.threadId, threadId))
    .limit(1);
  return queued.length === 0;
};

/**
 * Store a member's message in the thread's queue: the one way a message gets
 * there, whether the member queued it or sent it while their computer was
 * away. `settleQueuedSend` follows the commit.
 */
export const storeQueuedSendOnTx = async ({
  heldSend,
  recordAuditEvent,
  send,
  thread,
  threadId,
  tx,
  uploadedFiles,
  userId,
}: StoreQueuedSendOnTxOptions): Promise<QueuedSendOutcome> => {
  // As before a turn starts: one whose lease lapsed ends here.
  if (
    heldSend !== undefined &&
    !(await canAcceptChatTurnOnTx({ pings: heldSend.pings, threadId, tx }))
  ) {
    return { type: "turn-running" };
  }
  const message = {
    id: send.message.id,
    send: heldSend === undefined ? send : heldSendOf(send, heldSend),
    senderUserId: userId,
    threadId,
    tx,
    uploadedFileIds: uploadedFiles.map((file) => file.id),
  };
  const checked = await checkEnqueueOnTx(message);
  if (checked.type === "already-queued") {
    return {
      type: "stored",
      created: false,
      item: checked.item,
      hold: await readChatQueueHoldOnTx({ threadId, tx }),
    };
  }
  if (checked.type !== "free") {
    return { type: "refused", refusal: checked };
  }
  const startsThread =
    heldSend === undefined && (await isFirstMessageOnTx({ threadId, tx }));
  const queued = { ...message, position: checked.position };
  const stored =
    heldSend === undefined
      ? ({
          type: "stored",
          item: await insertQueuedChatMessageOnTx(queued),
        } as const)
      : await admitAndHoldSendOnTx(queued);
  if (stored.type === "not-admitted") {
    return stored;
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
  if (startsThread) {
    // The turn stores no place (`queuedSendBody`), and settles the rest.
    await applySendThreadSettingsOnTx({
      recordAuditEvent,
      settings: {
        adoption: null,
        matters: { type: "created" },
        runTarget: { requested: send.runTarget, resumed: false },
      },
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
  return {
    type: "stored",
    created: true,
    item: stored.item,
    hold: await readChatQueueHoldOnTx({ threadId, tx }),
  };
};

type StoredQueuedSendResult = Result<
  StoredQueuedSend,
  HandlerError<403 | 404 | 409> | SafeDbError
>;

type SettleQueuedSendOptions = Omit<
  StoreQueuedSendOptions,
  "heldSend" | "send"
> & {
  /** What the transaction answered; undefined when the thread is not theirs. */
  written: Result<QueuedSendOutcome | undefined, SafeDbError>;
};

/**
 * What follows the write of `storeQueuedSendOnTx`: the files of a message that
 * was not queued are deleted, and a queued one is announced. The queue is rung
 * after the commit, so a thread that is free, or a computer that connected
 * meanwhile, takes the message at once.
 */
export const settleQueuedSend = async ({
  organizationId,
  recordAuditEvent,
  safeDb,
  threadId,
  uploadedFiles,
  userId,
  workspaceId,
  written,
}: SettleQueuedSendOptions): Promise<StoredQueuedSendResult> => {
  const outcome = written.andThen((result) => {
    if (result === undefined) {
      return Result.err(chatThreadNotFound());
    }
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
  // may: the deletion keeps what the queue or the stored message names.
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

/** `storeQueuedSendOnTx` in a transaction of its own, settled. */
export const storeQueuedSend = async ({
  heldSend,
  safeDb,
  send,
  ...scope
}: StoreQueuedSendOptions): Promise<StoredQueuedSendResult> => {
  const { organizationId, threadId, userId } = scope;
  const written = await withChatRunPings(
    async (pings) =>
      await safeDb(async (tx) => {
        const thread = await lockQueueThreadOnTx({
          forSend: true,
          organizationId,
          threadId,
          tx,
          userId,
        });
        return thread === undefined
          ? undefined
          : await storeQueuedSendOnTx({
              heldSend:
                heldSend === undefined ? undefined : { ...heldSend, pings },
              recordAuditEvent: scope.recordAuditEvent,
              send,
              thread,
              threadId,
              tx,
              uploadedFiles: scope.uploadedFiles,
              userId,
            });
      }),
  );
  return await settleQueuedSend({ ...scope, safeDb, written });
};
