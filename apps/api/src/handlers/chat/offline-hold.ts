import { panic, Result } from "better-result";
import { and, count, eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import {
  CHAT_QUEUE_ERROR_CODE,
  CHAT_QUEUE_HOLD_REASON,
  CHAT_QUEUE_PER_SENDER_LIMIT,
  CHAT_SEND_QUEUES_INSTEAD_CODE,
} from "@stll/api-contract/chat-queue";
import {
  CHAT_RUN_TARGET_KIND,
  type ChatLocalRunTarget,
} from "@stll/api-contract/chat-run-target";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { chatQueuedMessages, chatQueueHolds, chatTurns } from "@/api/db/schema";
import {
  type ChatSendRequest,
  type QueuedChatSend,
  queuedChatSendSchema,
} from "@/api/handlers/chat/chat-schema";
import { resolveLocalRunControl } from "@/api/handlers/chat/local-run-plan";
import {
  routeLocalRun,
  routeWaitsForComputer,
} from "@/api/handlers/chat/local-run-route";
import {
  type ChatQueueHold,
  type ChatQueueItem,
  enqueueChatMessageOnTx,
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
import type { PersistableChatMessage } from "@/api/handlers/chat/types";
import {
  deleteUploadedChatFiles,
  type UploadedChatFile,
} from "@/api/handlers/chat/upload-files";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { announceChatQueueChange } from "@/api/lib/chat/chat-queue-announcement";
import { ACTIVE_CHAT_TURN_STATUSES } from "@/api/lib/chat/turn-status";
import {
  lockChatThreadForTurnOnTx,
  lockMemberAccessRow,
} from "@/api/lib/db/aggregate-lock";
import {
  computerAwayExpiryOf,
  holdChatQueueOnTx,
} from "@/api/lib/db/chat-queue-gate";
import type { DesktopRunnerControl } from "@/api/lib/desktop-runner/control";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { failureSink } from "@/api/lib/observability/failure-sinks";
import { observeFailure } from "@/api/lib/observability/observe-failure";

const offlineHoldCleanupFailed = failureSink({
  name: "chat.offline-hold.cleanup",
  policy: "grade",
});

type HoldDirectSendOutcome =
  | { type: "proceed" }
  | {
      type: "held";
      item: ChatQueueItem;
      hold: ChatQueueHold | null;
    };

type HoldDirectSendOptions = {
  body: ChatSendRequest;
  control: DesktopRunnerControl;
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  target: ChatLocalRunTarget;
  threadSettings: SendThreadSettings;
  uploadedFiles: readonly UploadedChatFile[];
  uploadedMessage: PersistableChatMessage;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
};

type TxHoldOutcome =
  | { type: "not-found" }
  | { type: "turn-running" }
  | { type: "turn-awaiting-member" }
  | { type: "queued-ahead" }
  | { type: "full" }
  | { type: "sender-full" }
  | { type: "not-sender" }
  | { type: "sent" }
  | {
      type: "held";
      created: boolean;
      item: ChatQueueItem;
      hold: ChatQueueHold | null;
    };

const buildQueuedSend = (
  body: ChatSendRequest,
  uploadedMessage: PersistableChatMessage,
): QueuedChatSend | null => {
  if (
    "resume" in body ||
    body.message.role !== "user" ||
    body.turnIntent !== undefined ||
    body.truncateAfterMessageId !== undefined ||
    body.answerAgain !== undefined
  ) {
    return null;
  }
  const {
    threadId: _threadId,
    runId: _runId,
    answerAgain: _answerAgain,
    truncateAfterMessageId: _truncateAfterMessageId,
    turnIntent: _turnIntent,
    ...rest
  } = body;
  const parsed = v.safeParse(queuedChatSendSchema, {
    ...rest,
    message: {
      ...body.message,
      parts: uploadedMessage.parts,
      role: "user",
    },
  });
  return parsed.success ? parsed.output : null;
};

const refusalOfTxOutcome = (
  outcome: Exclude<TxHoldOutcome, { type: "held" }>,
): HandlerError => {
  switch (outcome.type) {
    case "not-found":
      return chatThreadNotFound();
    case "turn-running":
      return new HandlerError({
        status: 409,
        code: CHAT_SEND_QUEUES_INSTEAD_CODE.turnRunning,
        message: "A turn is already running in this chat",
      });
    case "turn-awaiting-member":
      return new HandlerError({
        status: 409,
        code: CHAT_SEND_QUEUES_INSTEAD_CODE.turnAwaitingMember,
        message: "A turn is waiting on you in this chat",
      });
    case "queued-ahead":
      return new HandlerError({
        status: 409,
        code: CHAT_SEND_QUEUES_INSTEAD_CODE.queuedAhead,
        message: "Other messages are waiting ahead of this one in this chat",
      });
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
    case "not-sender":
      return notQueuedMessageSender();
    case "sent":
      return queuedMessageSent();
    default:
      outcome satisfies never;
      return panic("Unhandled offline hold outcome");
  }
};

/**
 * Hold a direct member send aimed at a computer when no ready computer can
 * take it right now: store the message in `chat_queued_messages` and place
 * (or preserve) a `computer-away` hold atomically under the thread lock so
 * it sends automatically when the computer reconnects.
 *
 * Returns `{ type: "proceed" }` when a computer can take the turn now or the
 * request is not a plain new user send.
 */
export const holdDirectSendWhenComputerAway = async ({
  body,
  control,
  organizationId,
  recordAuditEvent,
  safeDb,
  target,
  threadSettings,
  uploadedFiles,
  uploadedMessage,
  userId,
  workspaceId,
}: HoldDirectSendOptions): Promise<
  Result<HoldDirectSendOutcome, HandlerError | SafeDbError>
> => {
  const queuedSend = buildQueuedSend(body, uploadedMessage);
  if (queuedSend === null) {
    return Result.ok({ type: "proceed" });
  }
  const route = await routeLocalRun({
    control,
    owner: { organizationId, userId },
    target,
  });
  if (Result.isError(route) || !routeWaitsForComputer(route.value)) {
    return Result.ok({ type: "proceed" });
  }

  const threadId = body.threadId;
  const written = await safeDb(async (tx): Promise<TxHoldOutcome> => {
    if (
      (await lockMemberAccessRow({
        tx,
        organizationId,
        userId,
        mode: "share",
      })) === undefined
    ) {
      return { type: "not-found" };
    }
    if (!(await lockChatThreadForTurnOnTx({ threadId, tx }))) {
      return { type: "not-found" };
    }
    const activeTurn = (
      await tx
        .select({ status: chatTurns.status })
        .from(chatTurns)
        .where(
          and(
            eq(chatTurns.threadId, threadId),
            inArray(chatTurns.status, ACTIVE_CHAT_TURN_STATUSES),
          ),
        )
        .limit(1)
    ).at(0);
    if (activeTurn !== undefined) {
      return activeTurn.status === "awaiting-user"
        ? { type: "turn-awaiting-member" }
        : { type: "turn-running" };
    }

    const existingHold = (
      await tx
        .select({
          reason: chatQueueHolds.reason,
          turnId: chatQueueHolds.turnId,
          queuedMessageId: chatQueueHolds.queuedMessageId,
          refusalCode: chatQueueHolds.refusalCode,
        })
        .from(chatQueueHolds)
        .where(eq(chatQueueHolds.threadId, threadId))
        .limit(1)
    ).at(0);
    const queuedCount =
      (
        await tx
          .select({ count: count() })
          .from(chatQueuedMessages)
          .where(eq(chatQueuedMessages.threadId, threadId))
      ).at(0)?.count ?? 0;
    if (queuedCount > 0 && existingHold === undefined) {
      return { type: "queued-ahead" };
    }

    await applySendThreadSettingsOnTx({
      recordAuditEvent,
      settings: threadSettings,
      threadId,
      tx,
      userId,
      workspaceId,
    });

    const enqueued = await enqueueChatMessageOnTx({
      id: queuedSend.message.id,
      send: queuedSend,
      senderUserId: userId,
      threadId,
      tx,
      uploadedFileIds: uploadedFiles.map(({ id }) => id),
    });
    switch (enqueued.type) {
      case "full":
      case "sender-full":
      case "not-sender":
      case "sent":
        return { type: enqueued.type };
      case "already-queued":
        return {
          type: "held",
          created: false,
          item: enqueued.item,
          hold: existingHold ?? null,
        };
      case "queued": {
        let hold: ChatQueueHold | null = existingHold ?? null;
        if (enqueued.item.position === 1 && existingHold === undefined) {
          await holdChatQueueOnTx({
            hold: {
              reason: CHAT_QUEUE_HOLD_REASON.computerAway,
              holdExpiresAt: computerAwayExpiryOf(enqueued.item.createdAt),
            },
            threadId,
            tx,
          });
          hold = {
            reason: CHAT_QUEUE_HOLD_REASON.computerAway,
            turnId: null,
            queuedMessageId: null,
            refusalCode: null,
          };
        }
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.CREATE,
          resourceType: AUDIT_RESOURCE_TYPE.CHAT_MESSAGE,
          resourceId: queuedSend.message.id,
          workspaceId,
          metadata: { threadId, queued: true, heldComputerAway: true },
        });
        return { type: "held", created: true, item: enqueued.item, hold };
      }
      default:
        enqueued satisfies never;
        return panic("Unhandled enqueue outcome");
    }
  });

  if (Result.isError(written)) {
    return Result.err(written.error);
  }
  const outcome = written.value;
  if (outcome.type !== "held") {
    return Result.err(refusalOfTxOutcome(outcome));
  }
  // A retry of an already-queued message does not keep duplicate inline uploads.
  if (!outcome.created && uploadedFiles.length > 0) {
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
        sink: offlineHoldCleanupFailed,
        ctx: { feature: "chat.queue", step: "offline-hold-cleanup", threadId },
      });
    }
  }
  if (outcome.created) {
    await announceChatQueueChange({
      organizationId,
      roles: QUEUE_READING_ROLES,
      threadIds: [threadId],
      userId,
    });
  }
  return Result.ok({
    type: "held",
    item: outcome.item,
    hold: outcome.hold,
  });
};

type MaybeHoldDirectSendOfflineOptions = {
  answerAgain: unknown;
  body: ChatSendRequest;
  hasLocalRun: boolean;
  localRunRuntime: { control: DesktopRunnerControl } | undefined;
  onHeld: () => void;
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  resume: unknown;
  safeDb: SafeDb;
  serverStartedTurn: unknown;
  threadSettings: SendThreadSettings;
  uploadedFiles: readonly UploadedChatFile[];
  uploadedMessage: PersistableChatMessage;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
};

/**
 * Direct-send entry point for `send-message.ts`: checks whether this request
 * is a direct member send bound for a local computer that is currently offline
 * and, if so, holds it and returns the `202` JSON response.
 */
export const maybeHoldDirectSendOffline = async ({
  answerAgain,
  body,
  hasLocalRun,
  localRunRuntime,
  onHeld,
  organizationId,
  recordAuditEvent,
  resume,
  safeDb,
  serverStartedTurn,
  threadSettings,
  uploadedFiles,
  uploadedMessage,
  userId,
  workspaceId,
}: MaybeHoldDirectSendOfflineOptions): Promise<
  Result<Response | null, HandlerError | SafeDbError>
> => {
  if (
    !hasLocalRun ||
    body.runTarget?.kind !== CHAT_RUN_TARGET_KIND.local ||
    serverStartedTurn !== undefined ||
    resume !== undefined ||
    answerAgain !== null
  ) {
    return Result.ok(null);
  }
  const held = await holdDirectSendWhenComputerAway({
    body,
    control: resolveLocalRunControl(localRunRuntime),
    organizationId,
    recordAuditEvent,
    safeDb,
    target: body.runTarget,
    threadSettings,
    uploadedFiles,
    uploadedMessage,
    userId,
    workspaceId,
  });
  if (Result.isError(held)) {
    return Result.err(held.error);
  }
  if (held.value.type !== "held") {
    return Result.ok(null);
  }
  onHeld();
  return Result.ok(
    Response.json(
      { queued: true, item: held.value.item, hold: held.value.hold },
      { status: 202 },
    ),
  );
};
