import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { chatThreadsChangedRealtimeEvent } from "@stll/api-contract";
import {
  CHAT_THREAD_PARTICIPANT_ROLE,
  CHAT_THREAD_SHARE_REFUSAL_CODE,
  CHAT_THREAD_SHARE_TARGET,
} from "@stll/api-contract/chat-thread-shares";

import { endChatThreadCoworkAsSystem } from "@/api/db/root";
import { abortableTx, abortTransaction } from "@/api/db/safe-db";
import { chatThreads, chatThreadShares } from "@/api/db/schema";
import {
  chatThreadAccessColumns,
  readableChatThreadPredicate,
} from "@/api/handlers/chat/thread-shares/access";
import {
  CHAT_THREAD_SHARE_EVENT,
  coworkEndedAuditEvent,
  endInFlightCoworkOnTx,
  memberShareOf,
  notParticipantError,
  shareAuditEvent,
  threadParams,
} from "@/api/handlers/chat/thread-shares/shared";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { withChatRunPings } from "@/api/lib/chat/chat-run-pings";
import { lockChatThreadForTurnOnTx } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { broadcastToUser } from "@/api/lib/sse";

const config = {
  effect: "write",
  contract: "patch",
  permissions: { chat: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "chat_thread_ui" },
  params: threadParams,
  aggregateMutation: {
    type: "independent",
    reason:
      "Deletes only the share naming the caller; the delete is atomic and no other row reads or depends on it.",
  },
  realtime: noResourceSetUpdates(
    "Per-person chat lists: the caller's own devices learn of it from the chat-threads.changed user event this handler sends.",
  ),
} satisfies HandlerConfig;

/**
 * Leave a thread shared with the caller by name. A thread the caller reads
 * only through its matter share cannot be left: only its owner ends that.
 */
const leaveChatThread = createSafeRootHandler(
  config,
  async function* ({
    params: { threadId },
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    const organizationId = session.activeOrganizationId;
    const reader = { organizationId, userId: user.id };
    const left = yield* Result.await(
      withChatRunPings(
        async (pings) =>
          await abortableTx(safeDb, async (tx) => {
            // Read before the delete: the share being removed may be what makes
            // the thread readable. A participant who has lost the thread's matter
            // can still leave; the entry then names no matter.
            const thread = (
              await tx
                .select({
                  workspaceId: chatThreads.workspaceId,
                  ...chatThreadAccessColumns(reader),
                })
                .from(chatThreads)
                .where(
                  and(
                    eq(chatThreads.id, threadId),
                    readableChatThreadPredicate(reader),
                  ),
                )
                .limit(1)
            ).at(0);
            // A co-worker leaving takes their queued messages and running turn
            // with them, while their share still lets them.
            // Under the thread lock, so a message they queue meanwhile waits
            // for this and then finds them gone.
            const ended =
              thread?.sharedRole === CHAT_THREAD_PARTICIPANT_ROLE.cowork &&
              (await lockChatThreadForTurnOnTx({ threadId, tx }))
                ? await endInFlightCoworkOnTx({
                    of: { type: "member", userId: user.id },
                    pings,
                    threadId,
                    tx,
                  })
                : undefined;
            const deleted = (
              await tx
                .delete(chatThreadShares)
                .where(
                  memberShareOf({ threadId, organizationId, userId: user.id }),
                )
                .returning({ role: chatThreadShares.role })
            ).at(0);
            if (deleted === undefined) {
              abortTransaction(
                thread !== undefined && thread.ownerUserId !== user.id
                  ? new HandlerError({
                      status: 409,
                      code: CHAT_THREAD_SHARE_REFUSAL_CODE.matterShareCannotBeLeft,
                      message:
                        "You see this chat because it is shared with everyone in its matter. Only the person who owns it can stop sharing it.",
                    })
                  : notParticipantError(),
              );
            }
            await recordAuditEvent(
              tx,
              shareAuditEvent({
                threadId,
                workspaceId: thread?.workspaceId ?? null,
                target: {
                  type: CHAT_THREAD_SHARE_TARGET.member,
                  userId: user.id,
                },
                event: CHAT_THREAD_SHARE_EVENT.left,
                role: { old: deleted.role, new: null },
                ended,
              }),
            );
            return { readable: thread !== undefined };
          }),
      ),
    );
    // A participant who can no longer read the thread (a matter it draws on
    // or is pinned to is lost to them) no longer passes its row policies, so
    // what they left in flight ends on the system connection, by the same
    // routine, once their share is gone.
    if (!left.readable) {
      yield* Result.await(
        Result.tryPromise(
          async () =>
            await withChatRunPings(
              async (pings) =>
                await endChatThreadCoworkAsSystem(async (tx) => {
                  const ended = await endInFlightCoworkOnTx({
                    of: { type: "member", userId: user.id },
                    pings,
                    threadId,
                    tx,
                  });
                  await recordAuditEvent(
                    tx,
                    coworkEndedAuditEvent({ ended, threadId, userId: user.id }),
                  );
                }),
            ),
        ),
      );
    }
    broadcastToUser(user.id, organizationId, chatThreadsChangedRealtimeEvent());
    return Result.ok({ left: true });
  },
);

export default leaveChatThread;
