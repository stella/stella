import { Result } from "better-result";

import { CHAT_TURN_PERMISSIONS } from "@/api/handlers/chat/chat-turn-state";
import { lockQueueThreadOnTx } from "@/api/handlers/chat/queue/chat-queue-store";
import {
  chatQueueThreadParams,
  chatThreadNotFound,
} from "@/api/handlers/chat/queue/shared";
import { QUEUE_READING_ROLES } from "@/api/handlers/chat/thread-shares/reader-view";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { announceChatQueueChange } from "@/api/lib/chat/chat-queue-announcement";
import { ringChatQueue } from "@/api/lib/chat/chat-queue-doorbell";
import {
  releaseChatQueueOnTx,
  resetComputerWaitsOnTx,
} from "@/api/lib/db/chat-queue-gate";

const config = {
  effect: "write",
  contract: "patch",
  permissions: CHAT_TURN_PERMISSIONS,
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "assistant_chat" },
  description:
    "Resume the thread's queue, whatever held it. The next queued message " +
    "goes once the thread's turn has ended. Messages that wait for your " +
    "computer wait the full time again.",
  params: chatQueueThreadParams,
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["chatThread"],
  },
} satisfies HandlerConfig;

const resumeChatQueue = createSafeRootHandler(
  config,
  async function* ({ params: { threadId }, safeDb, session, user }) {
    const resumed = yield* Result.await(
      safeDb(async (tx) => {
        const thread = await lockQueueThreadOnTx({
          organizationId: session.activeOrganizationId,
          threadId,
          tx,
          userId: user.id,
        });
        if (thread === undefined) {
          return false;
        }
        // The banner speaks for the whole queue, and so does this click.
        await resetComputerWaitsOnTx({ threadId, tx });
        await releaseChatQueueOnTx({ threadId, tx });
        return true;
      }),
    );
    if (!resumed) {
      return Result.err(chatThreadNotFound());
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

export default resumeChatQueue;
