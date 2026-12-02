import { Result } from "better-result";

import { chatQueueChangedRealtimeEvent } from "@stll/api-contract";
import type { ChatThreadParticipantRole } from "@stll/api-contract/chat-thread-shares";

import { readChatQueueAudience } from "@/api/db/root";
import type { SafeId } from "@/api/lib/branded-types";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { broadcastToUser } from "@/api/lib/sse";

/** Who reads a changed queue could not be read; only its changer is told. */
const audienceUnavailable = failureSink({
  event: "chat.queue.audience_unavailable",
  expected: [],
});

/**
 * Tell everyone who reads the queues of `threadIds` (each thread's owner and
 * the participants of `roles`, `QUEUE_READING_ROLES` of the reader view)
 * that one of them changed (its messages, or what holds it), so
 * every open chat of it reads it again, whoever made the change. Call it
 * after the commit that changed it: a read before that sees the old queue.
 * The event carries nothing, so one for a write that rolled back costs a
 * re-read. A turn that starts or ends announces itself (`withChatRunPings`),
 * and clients read the queues again on that too, so the queue a turn's
 * acceptance or end changed needs no announcement of its own.
 *
 * `userId`, the member who made the change, is always told, even when who
 * else reads the queue cannot be read: their own other devices then still
 * follow. Never rejects.
 */
export const announceChatQueueChange = async ({
  organizationId,
  roles,
  threadIds,
  userId,
}: {
  organizationId: SafeId<"organization">;
  roles: readonly ChatThreadParticipantRole[];
  threadIds: readonly SafeId<"chatThread">[];
  userId: SafeId<"user">;
}): Promise<void> => {
  const audience = await Result.tryPromise(
    async () =>
      await readChatQueueAudience({ organizationId, roles, threadIds }),
  );
  if (audience.isErr()) {
    observeFailure(audience.error, {
      sink: audienceUnavailable,
      ctx: { feature: "chat.queue", step: "audience" },
    });
  }
  const recipients = new Set([userId, ...audience.unwrapOr([])]);
  for (const recipient of recipients) {
    broadcastToUser(recipient, organizationId, chatQueueChangedRealtimeEvent());
  }
};
