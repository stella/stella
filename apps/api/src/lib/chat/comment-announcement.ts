import { chatCommentsChangedRealtimeEvent } from "@stll/api-contract";
import { CHAT_THREAD_PARTICIPANT_ROLES } from "@stll/api-contract/chat-thread-shares";

import { readChatQueueAudience } from "@/api/db/root";
import { detached } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import { broadcastToUser } from "@/api/lib/sse";

/**
 * Tell everyone who reads the thread, whatever their role in it, that its
 * comments changed, so an open chat reads them again. Call it after the commit.
 * The event carries nothing, and each reader reads under their own row
 * policies. The author is told even when the others cannot be read.
 */
export const announceChatCommentsChange = ({
  organizationId,
  threadId,
  userId,
}: {
  organizationId: SafeId<"organization">;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
}): void => {
  broadcastToUser(userId, organizationId, chatCommentsChangedRealtimeEvent());
  detached(async () => {
    const readers = await readChatQueueAudience({
      organizationId,
      roles: CHAT_THREAD_PARTICIPANT_ROLES,
      threadIds: [threadId],
    });
    for (const reader of readers) {
      if (reader !== userId) {
        broadcastToUser(
          reader,
          organizationId,
          chatCommentsChangedRealtimeEvent(),
        );
      }
    }
  }, "chat-comments.announce");
};
