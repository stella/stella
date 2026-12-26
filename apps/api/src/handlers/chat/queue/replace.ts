import { panic, Result } from "better-result";
import * as v from "valibot";

import { CHAT_QUEUE_ERROR_CODE } from "@stll/api-contract/chat-queue";

import { queuedChatSendSchema } from "@/api/handlers/chat/chat-schema";
import { CHAT_TURN_PERMISSIONS } from "@/api/handlers/chat/chat-turn-state";
import {
  hasOnlyStoredAttachments,
  lockQueueThreadOnTx,
  queuedMessageSenderOnTx,
  readQueuedChatMessageRevisionOnTx,
  replaceQueuedChatMessageOnTx,
} from "@/api/handlers/chat/queue/chat-queue-store";
import {
  chatQueuedMessageParams,
  chatThreadNotFound,
  notQueuedMessageSender,
  queuedMessageChanged,
  queuedMessageInlineFile,
  queuedMessageNotFound,
  queuedMessageSent,
  queuedMessageTargetRequired,
} from "@/api/handlers/chat/queue/shared";
import { mayActOnChatThread } from "@/api/handlers/chat/thread-shares/actor";
import { QUEUE_READING_ROLES } from "@/api/handlers/chat/thread-shares/reader-view";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { announceChatQueueChange } from "@/api/lib/chat/chat-queue-announcement";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { enforceWritePrecondition } from "@/api/lib/write-contract/write-contract";

const config = {
  effect: "write",
  // `send` is the one field and is replaced whole; `revision` is checked
  // against the stored one under the thread lock, as billing drafts check
  // theirs.
  contract: "patch",
  permissions: CHAT_TURN_PERMISSIONS,
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "assistant_chat" },
  description:
    "Rewrite a queued message, only at the revision you last read: 409 " +
    "`queued_message_changed` when it changed since, `queued_message_sent` " +
    "once it was sent. The message keeps its place in the queue. An edit " +
    "without `runTarget` or `shownPlace` keeps where it runs; one that moves " +
    "it to another agent names `runTarget`, or it is refused with 422 " +
    "`queued_message_target_required`. No edit raises its approval level.",
  params: chatQueuedMessageParams,
  body: v.object({
    revision: v.pipe(v.number(), v.integer(), v.minValue(0)),
    send: queuedChatSendSchema,
  }),
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["chatThread"],
  },
} satisfies HandlerConfig;

const replaceQueuedChatMessage = createSafeRootHandler(
  config,
  async function* ({
    body: { revision, send },
    params: { messageId, threadId },
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    if (send.message.id !== messageId) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: CHAT_QUEUE_ERROR_CODE.idChanged,
          message: "A queued message keeps its id",
        }),
      );
    }
    if (!hasOnlyStoredAttachments(send)) {
      return Result.err(queuedMessageInlineFile());
    }
    const outcome = yield* Result.await(
      safeDb(async (tx) => {
        const thread = await lockQueueThreadOnTx({
          organizationId: session.activeOrganizationId,
          threadId,
          tx,
          userId: user.id,
        });
        if (thread === undefined) {
          return undefined;
        }
        // Only its sender edits a queued message: it is sent as them.
        const sender = await queuedMessageSenderOnTx({
          id: messageId,
          threadId,
          tx,
        });
        if (
          sender !== undefined &&
          !mayActOnChatThread("editQueued", {
            authorId: sender,
            callerId: user.id,
            ownerUserId: thread.ownerUserId,
          })
        ) {
          return { type: "not-sender" } as const;
        }
        // The thread lock holds the queue still: a revision read here is the
        // one the replacement writes over.
        const storedRevision = await readQueuedChatMessageRevisionOnTx({
          id: messageId,
          threadId,
          tx,
        });
        if (
          storedRevision !== undefined &&
          enforceWritePrecondition({
            type: "revision",
            field: "revision",
            storedRevision,
            expectedRevision: revision,
            resource: "Queued message",
          }) !== null
        ) {
          return { type: "stale" } as const;
        }
        const replaced = await replaceQueuedChatMessageOnTx({
          expectedRevision: revision,
          id: messageId,
          send,
          threadId,
          tx,
        });
        if (replaced.type === "changed") {
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.CHAT_MESSAGE,
            resourceId: messageId,
            workspaceId: thread.workspaceId,
            metadata: { threadId, queued: true },
          });
        }
        return replaced;
      }),
    );
    if (outcome === undefined) {
      return Result.err(chatThreadNotFound());
    }
    switch (outcome.type) {
      case "changed":
        await announceChatQueueChange({
          organizationId: session.activeOrganizationId,
          roles: QUEUE_READING_ROLES,
          threadIds: [threadId],
          userId: user.id,
        });
        return Result.ok({ item: outcome.item });
      case "stale":
        return Result.err(queuedMessageChanged());
      case "sent":
        return Result.err(queuedMessageSent());
      case "target-required":
        return Result.err(queuedMessageTargetRequired());
      case "not-found":
        return Result.err(queuedMessageNotFound());
      case "not-sender":
        return Result.err(notQueuedMessageSender());
      default:
        outcome satisfies never;
        return panic("Unhandled queued message change");
    }
  },
);

// Every queue change locks the member's thread first, the row its turns
// lock, and writes only that thread's queue.

export default replaceQueuedChatMessage;
