import { Result } from "better-result";
import * as v from "valibot";

import { CHAT_TURN_PERMISSIONS } from "@/api/handlers/chat/chat-turn-state";
import {
  lockQueueThreadOnTx,
  moveQueuedChatMessageOnTx,
  queuedMessageSenderOnTx,
} from "@/api/handlers/chat/queue/chat-queue-store";
import {
  chatQueuedMessageParams,
  chatThreadNotFound,
  notQueuedMessageSender,
  queuedMessageNotFound,
} from "@/api/handlers/chat/queue/shared";
import { mayActOnChatThread } from "@/api/handlers/chat/thread-shares/actor";
import { QUEUE_READING_ROLES } from "@/api/handlers/chat/thread-shares/reader-view";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { announceChatQueueChange } from "@/api/lib/chat/chat-queue-announcement";
import { ringChatQueue } from "@/api/lib/chat/chat-queue-doorbell";
import { resourceIdSchema } from "@/api/lib/custom-schema";

const config = {
  effect: "write",
  contract: "patch",
  permissions: CHAT_TURN_PERMISSIONS,
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "assistant_chat" },
  description:
    "Move a queued message before another queued message of the thread, " +
    "or to the end with `beforeId: null`.",
  params: chatQueuedMessageParams,
  body: v.object({ beforeId: v.nullable(resourceIdSchema("chatMessage")) }),
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["chatThread"],
  },
} satisfies HandlerConfig;

const moveQueuedChatMessage = createSafeRootHandler(
  config,
  async function* ({
    body: { beforeId },
    params: { messageId, threadId },
    safeDb,
    session,
    user,
  }) {
    const moved = yield* Result.await(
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
        // Its sender or the thread's owner moves a queued message.
        const sender = await queuedMessageSenderOnTx({
          id: messageId,
          threadId,
          tx,
        });
        if (
          sender !== undefined &&
          !mayActOnChatThread("moveQueued", {
            authorId: sender,
            callerId: user.id,
            ownerUserId: thread.ownerUserId,
          })
        ) {
          return "not-sender" as const;
        }
        return await moveQueuedChatMessageOnTx({
          beforeId,
          id: messageId,
          threadId,
          tx,
        });
      }),
    );
    if (moved === undefined) {
      return Result.err(chatThreadNotFound());
    }
    if (moved === "not-found") {
      return Result.err(queuedMessageNotFound());
    }
    if (moved === "not-sender") {
      return Result.err(notQueuedMessageSender());
    }
    await announceChatQueueChange({
      organizationId: session.activeOrganizationId,
      roles: QUEUE_READING_ROLES,
      threadIds: [threadId],
      userId: user.id,
    });
    ringChatQueue(threadId);
    return Result.ok({});
  },
);

// Every queue change locks the member's thread first, the row its turns
// lock, and writes only that thread's queue.

export default moveQueuedChatMessage;
