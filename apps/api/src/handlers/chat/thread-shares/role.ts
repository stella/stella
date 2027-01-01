import { Result } from "better-result";
import * as v from "valibot";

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
  participantRoleSchema,
  refuseCoworkOnComputerOnTx,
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
  body: v.object({ role: participantRoleSchema }),
  aggregateMutation: { type: "aggregate", aggregates: ["chatThread"] },
  realtime: noResourceSetUpdates(
    "Per-person chat lists: the colleague's devices learn of the new role from the chat-threads.changed user event this handler sends.",
  ),
} satisfies HandlerConfig;

/**
 * Change what a named colleague may do in one of the caller's own threads.
 * Taking co-working from them removes the messages they queued and stops the
 * turn their message started, unless the thread's matter share still lets
 * them co-work; setting the role they already hold changes nothing and
 * records nothing.
 */
const changeChatThreadParticipantRole = createSafeRootHandler(
  config,
  async function* ({
    body: { role },
    params: { threadId, userId: requestedUserId },
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    const organizationId = session.activeOrganizationId;
    const participantId = brandPersistedUserId(requestedUserId);
    const changed = yield* Result.await(
      withChatRunPings(
        async (pings) =>
          await abortableTx(safeDb, async (tx) => {
            const owned = await lockOwnedThreadOnTx({
              tx,
              threadId,
              organizationId,
              userId: user.id,
            });
            refuseCoworkOnComputerOnTx(owned, role);
            const share = memberShareOf({
              threadId,
              organizationId,
              userId: participantId,
            });
            // The thread lock serializes every change to its shares.
            const current = (
              await tx
                .select({ role: chatThreadShares.role })
                .from(chatThreadShares)
                .where(share)
                .limit(1)
            ).at(0);
            if (current === undefined) {
              abortTransaction(notParticipantError());
            }
            if (current.role === role) {
              return { role, changed: false, ended: undefined };
            }
            await tx.update(chatThreadShares).set({ role }).where(share);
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
                event: CHAT_THREAD_SHARE_EVENT.roleChanged,
                role: { old: current.role, new: role },
                ended,
              }),
            );
            return { role, changed: true, ended };
          }),
      ),
    );
    if (changed.changed) {
      broadcastToUser(
        participantId,
        organizationId,
        chatThreadsChangedRealtimeEvent(),
      );
    }
    await announceEndedInFlight({
      ended: changed.ended,
      organizationId,
      threadId,
      userId: user.id,
    });
    return Result.ok({ userId: participantId, role: changed.role });
  },
);

export default changeChatThreadParticipantRole;
