import { Result } from "better-result";

import { chatThreadsChangedRealtimeEvent } from "@stll/api-contract";
import { CHAT_THREAD_SHARE_TARGET } from "@stll/api-contract/chat-thread-shares";

import { abortableTx, abortTransaction } from "@/api/db/safe-db";
import { chatThreadShares } from "@/api/db/schema";
import {
  announceEndedInFlight,
  CHAT_THREAD_SHARE_EVENT,
  endInFlightCoworkOnTx,
  lockOwnedThreadOnTx,
  memberShareOf,
  notParticipantError,
  participantParams,
  shareAuditEvent,
} from "@/api/handlers/chat/thread-shares/shared";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { withChatRunPings } from "@/api/lib/chat/chat-run-pings";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { broadcastToUser } from "@/api/lib/sse";

const config = {
  effect: "write",
  contract: "patch",
  permissions: { chat: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "chat_thread_ui" },
  params: participantParams,
  aggregateMutation: { type: "aggregate", aggregates: ["chatThread"] },
  realtime: noResourceSetUpdates(
    "Per-person chat lists: the colleague's devices learn of the removal from the chat-threads.changed user event this handler sends.",
  ),
} satisfies HandlerConfig;

/**
 * Stop sharing one of the caller's own threads with a named colleague. They
 * lose the thread at once, unless the thread's matter share still covers them.
 */
const removeChatThreadParticipant = createSafeRootHandler(
  config,
  async function* ({
    params: { threadId, userId: requestedUserId },
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    const organizationId = session.activeOrganizationId;
    const participantId = brandPersistedUserId(requestedUserId);
    const endedWork = yield* Result.await(
      withChatRunPings(
        async (pings) =>
          await abortableTx(safeDb, async (tx) => {
            const owned = await lockOwnedThreadOnTx({
              tx,
              threadId,
              organizationId,
              userId: user.id,
            });
            const deleted = (
              await tx
                .delete(chatThreadShares)
                .where(
                  memberShareOf({
                    threadId,
                    organizationId,
                    userId: participantId,
                  }),
                )
                .returning({ role: chatThreadShares.role })
            ).at(0);
            if (deleted === undefined) {
              abortTransaction(notParticipantError());
            }
            // Their queued messages and running turn end with their co-working,
            // unless the matter share still lets them co-work.
            const ended = await endInFlightCoworkOnTx({
              of: { type: "lost-cowork" },
              organizationId,
              pings,
              threadId,
              tx,
            });
            await recordAuditEvent(
              tx,
              shareAuditEvent({
                threadId,
                workspaceId: owned.workspaceId,
                target: {
                  type: CHAT_THREAD_SHARE_TARGET.member,
                  userId: participantId,
                },
                event: CHAT_THREAD_SHARE_EVENT.removed,
                role: { old: deleted.role, new: null },
                ended,
              }),
            );
            return ended;
          }),
      ),
    );
    broadcastToUser(
      participantId,
      organizationId,
      chatThreadsChangedRealtimeEvent(),
    );
    await announceEndedInFlight({
      ended: endedWork,
      organizationId,
      threadId,
      userId: user.id,
    });
    return Result.ok({ removed: true });
  },
);

export default removeChatThreadParticipant;
