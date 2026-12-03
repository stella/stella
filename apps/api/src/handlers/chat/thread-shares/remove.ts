import { Result } from "better-result";

import { chatThreadsChangedRealtimeEvent } from "@stll/api-contract";
import { CHAT_THREAD_SHARE_TARGET } from "@stll/api-contract/chat-thread-shares";

import { abortableTx, abortTransaction } from "@/api/db/safe-db";
import { chatThreadShares } from "@/api/db/schema";
import {
  CHAT_THREAD_SHARE_EVENT,
  lockOwnedThreadOnTx,
  memberShareOf,
  notParticipantError,
  participantParams,
  shareAuditEvent,
} from "@/api/handlers/chat/thread-shares/shared";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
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
    yield* Result.await(
      abortableTx(safeDb, async (tx) => {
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
          }),
        );
      }),
    );
    broadcastToUser(
      participantId,
      organizationId,
      chatThreadsChangedRealtimeEvent(),
    );
    return Result.ok({ removed: true });
  },
);

export default removeChatThreadParticipant;
