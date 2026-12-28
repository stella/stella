import { Result } from "better-result";

import {
  CHAT_THREAD_SHARE_REFUSAL_CODE,
  CHAT_THREAD_SHARE_TARGET,
} from "@stll/api-contract/chat-thread-shares";

import { abortableTx, abortTransaction } from "@/api/db/safe-db";
import { chatThreadShares } from "@/api/db/schema";
import {
  announceEndedInFlight,
  CHAT_THREAD_SHARE_EVENT,
  endInFlightCoworkOnTx,
  lockOwnedThreadOnTx,
  matterShareOf,
  shareAuditEvent,
  threadParams,
} from "@/api/handlers/chat/thread-shares/shared";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { withChatRunPings } from "@/api/lib/chat/chat-run-pings";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

const config = {
  effect: "write",
  contract: "patch",
  permissions: { chat: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "chat_thread_ui" },
  params: threadParams,
  aggregateMutation: { type: "aggregate", aggregates: ["chatThread"] },
  realtime: noResourceSetUpdates(
    "Covered everyone who can open the matter; their chat lists drop the thread on their next read.",
  ),
} satisfies HandlerConfig;

/**
 * Stop sharing one of the caller's own threads with its matter. Colleagues
 * the thread is shared with by name keep their shares.
 */
const removeChatThreadMatterShare = createSafeRootHandler(
  config,
  async function* ({
    params: { threadId },
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    const organizationId = session.activeOrganizationId;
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
                .where(matterShareOf({ threadId, organizationId }))
                .returning({ role: chatThreadShares.role })
            ).at(0);
            if (deleted === undefined) {
              abortTransaction(
                new HandlerError({
                  status: 404,
                  code: CHAT_THREAD_SHARE_REFUSAL_CODE.notSharedWithMatter,
                  message: "This chat is not shared with its matter.",
                }),
              );
            }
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
                target: { type: CHAT_THREAD_SHARE_TARGET.matter },
                event: CHAT_THREAD_SHARE_EVENT.removed,
                role: { old: deleted.role, new: null },
                ended,
              }),
            );
            return ended;
          }),
      ),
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

export default removeChatThreadMatterShare;
