import { panic, Result } from "better-result";
import * as v from "valibot";

import { QUEUED_MESSAGE_FILES_ON_REMOVE } from "@stll/api-contract/chat-queue";
import { numberFromString } from "@stll/api-contract/http-input";

import { CHAT_TURN_PERMISSIONS } from "@/api/handlers/chat/chat-turn-state";
import {
  lockQueueThreadOnTx,
  parseQueuedChatSend,
  queuedMessageSenderOnTx,
} from "@/api/handlers/chat/queue/chat-queue-store";
import {
  chatQueuedMessageParams,
  chatThreadNotFound,
  notQueuedMessageSender,
  queuedMessageChanged,
  queuedMessageSent,
} from "@/api/handlers/chat/queue/shared";
import { mayActOnChatThread } from "@/api/handlers/chat/thread-shares/actor";
import { QUEUE_READING_ROLES } from "@/api/handlers/chat/thread-shares/reader-view";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  deleteChatFilesOnTx,
  handOffChatFileCleanup,
} from "@/api/lib/chat/chat-file-deletion";
import { announceChatQueueChange } from "@/api/lib/chat/chat-queue-announcement";
import { ringChatQueue } from "@/api/lib/chat/chat-queue-doorbell";
import { withdrawQueuedChatMessageOnTx } from "@/api/lib/db/chat-queue-gate";
import { shareLegalHoldFences } from "@/api/lib/workspaces/legal-holds/holds";

const config = {
  effect: "write",
  contract: "patch",
  permissions: CHAT_TURN_PERMISSIONS,
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "assistant_chat" },
  description:
    "Remove a queued message and answer it as it was queued (`message`), " +
    "so it can be written again, only at the `revision` you read (409 " +
    "`queued_message_changed` once it was edited since). `files`: " +
    "`delete` removes the files its queueing stored; `keep` leaves them in " +
    "the chat, to be sent again by reference. Idempotent: a message no " +
    "longer queued answers as removed with `message: null`, except one " +
    "that was sent (409 `queued_message_sent`).",
  params: chatQueuedMessageParams,
  query: v.object({
    files: v.picklist(Object.values(QUEUED_MESSAGE_FILES_ON_REMOVE)),
    revision: numberFromString(v.pipe(v.number(), v.integer(), v.minValue(0))),
  }),
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["chatThread"],
  },
} satisfies HandlerConfig;

const NO_FILES_DELETED = { type: "deleted", cleanup: [] } as const;

const cancelQueuedChatMessage = createSafeRootHandler(
  config,
  async function* ({
    params: { messageId, threadId },
    query: { files, revision },
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    const result = yield* Result.await(
      safeDb(async (tx) => {
        // What a legal hold keeps of the message and its files is read under
        // the organization's fence, which goes before the thread's row.
        await shareLegalHoldFences({
          tx,
          organizationIds: [session.activeOrganizationId],
        });
        const thread = await lockQueueThreadOnTx({
          organizationId: session.activeOrganizationId,
          threadId,
          tx,
          userId: user.id,
        });
        if (thread === undefined) {
          return undefined;
        }
        // Its sender or the thread's owner removes a queued message; the
        // files its enqueue stored are the sender's, removed only by them, now
        // or once a hold is released.
        const sender = await queuedMessageSenderOnTx({
          id: messageId,
          threadId,
          tx,
        });
        if (
          sender !== undefined &&
          !mayActOnChatThread("removeQueued", {
            authorId: sender,
            callerId: user.id,
            ownerUserId: thread.ownerUserId,
          })
        ) {
          return "not-sender" as const;
        }
        const filesOnRemove =
          sender === user.id ? files : QUEUED_MESSAGE_FILES_ON_REMOVE.keep;
        const withdrawal = await withdrawQueuedChatMessageOnTx({
          filesOnRemove,
          id: messageId,
          organizationId: session.activeOrganizationId,
          revision,
          threadId,
          tx,
        });
        if (withdrawal.type !== "withdrawn") {
          return { withdrawal, deletion: NO_FILES_DELETED };
        }
        const { outcome, uploadedFileIds } = withdrawal.message;
        await recordAuditEvent(tx, {
          action:
            outcome === "deleted" ? AUDIT_ACTION.DELETE : AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.CHAT_MESSAGE,
          resourceId: messageId,
          workspaceId: thread.workspaceId,
          metadata:
            outcome === "deleted"
              ? { threadId, queued: true }
              : { threadId, queued: true, change: "queued-message-ended" },
        });
        // Remove deletes the files its enqueue stored (Edit keeps them for
        // the composer); files it named that were stored before are never
        // its own.
        const deletion = await deleteChatFilesOnTx({
          fileIds:
            filesOnRemove === QUEUED_MESSAGE_FILES_ON_REMOVE.delete
              ? uploadedFileIds
              : [],
          organizationId: session.activeOrganizationId,
          recordAuditEvent,
          threadId,
          tx,
          userId: user.id,
          workspaceId: thread.workspaceId,
        });
        return { withdrawal, deletion };
      }),
    );
    if (result === undefined) {
      return Result.err(chatThreadNotFound());
    }
    if (result === "not-sender") {
      return Result.err(notQueuedMessageSender());
    }
    if (result.deletion.type === "deleted") {
      await handOffChatFileCleanup(result.deletion.cleanup);
    }
    const outcome = result.withdrawal;
    switch (outcome.type) {
      case "withdrawn":
      case "not-found": {
        await announceChatQueueChange({
          organizationId: session.activeOrganizationId,
          roles: QUEUE_READING_ROLES,
          threadIds: [threadId],
          userId: user.id,
        });
        // Removing the head, or the last message with its hold, may let
        // the queue go.
        ringChatQueue(threadId);
        return Result.ok({
          message:
            outcome.type === "withdrawn"
              ? parseQueuedChatSend(outcome.message.request).message
              : null,
        });
      }
      case "changed":
        return Result.err(queuedMessageChanged());
      case "sent":
        return Result.err(queuedMessageSent());
      default:
        outcome satisfies never;
        return panic("Unhandled queued message removal");
    }
  },
);

// Every queue change locks the member's thread first, the row its turns
// lock, and writes only that thread's queue.

export default cancelQueuedChatMessage;
