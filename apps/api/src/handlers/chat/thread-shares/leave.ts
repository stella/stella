import { Result } from "better-result";
import { and, eq, ne } from "drizzle-orm";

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
  announceEndedInFlight,
  CHAT_THREAD_SHARE_EVENT,
  type EndedInFlight,
  endInFlightCoworkOnTx,
  memberShareOf,
  notParticipantError,
  shareAuditEvent,
  threadParams,
} from "@/api/handlers/chat/thread-shares/shared";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { withChatRunPings } from "@/api/lib/chat/chat-run-pings";
import {
  chatThreadAccessColumns,
  readableChatThreadPredicate,
} from "@/api/lib/chat/thread-access";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { broadcastToUser } from "@/api/lib/sse";
import { lockChatThreadForHistoryRewrite } from "@/api/lib/workspaces/legal-holds/holds";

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

type LeaveAttempt =
  | { type: "left"; ended: EndedInFlight | undefined }
  | { type: "role-changed" }
  | { type: "unreadable" };

/**
 * Leave a thread shared with the caller by name. A thread the caller reads
 * only through its matter share cannot be left: only its owner ends that.
 * A co-worker leaving takes their queued messages and unsettled turn with
 * them, in the same transaction as their share.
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
    const share = memberShareOf({ threadId, organizationId, userId: user.id });

    // On the caller's own connection, while they can still read the thread.
    const leaveReadable = async () =>
      await withChatRunPings(
        async (pings) =>
          await abortableTx(safeDb, async (tx): Promise<LeaveAttempt> => {
            // First, so a message queued meanwhile waits for this and then
            // finds its sender gone. Only a writer takes it: a co-worker
            // does, a view reader does not.
            const locked = await lockChatThreadForHistoryRewrite({
              organizationId,
              threadId,
              tx,
            });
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
            if (thread === undefined) {
              return { type: "unreadable" };
            }
            const ended =
              locked &&
              thread.sharedRole === CHAT_THREAD_PARTICIPANT_ROLE.cowork
                ? await endInFlightCoworkOnTx({
                    of: { type: "member", userId: user.id },
                    organizationId,
                    pings,
                    threadId,
                    tx,
                  })
                : undefined;
            // Without that cleanup, only a share that does not co-work goes:
            // one made `cowork` since the read above is left to the system
            // routine below, which takes the lock.
            const deleted = (
              await tx
                .delete(chatThreadShares)
                .where(
                  ended === undefined
                    ? and(
                        share,
                        ne(
                          chatThreadShares.role,
                          CHAT_THREAD_PARTICIPANT_ROLE.cowork,
                        ),
                      )
                    : share,
                )
                .returning({ role: chatThreadShares.role })
            ).at(0);
            if (deleted === undefined) {
              const named =
                ended === undefined &&
                (
                  await tx
                    .select({ role: chatThreadShares.role })
                    .from(chatThreadShares)
                    .where(share)
                    .limit(1)
                ).length > 0;
              if (named) {
                return { type: "role-changed" };
              }
              abortTransaction(
                thread.ownerUserId === user.id
                  ? notParticipantError()
                  : new HandlerError({
                      status: 409,
                      code: CHAT_THREAD_SHARE_REFUSAL_CODE.matterShareCannotBeLeft,
                      message:
                        "You see this chat because it is shared with everyone in its matter. Only the person who owns it can stop sharing it.",
                    }),
              );
            }
            await recordAuditEvent(
              tx,
              shareAuditEvent({
                threadId,
                workspaceId: thread.workspaceId,
                target: {
                  type: CHAT_THREAD_SHARE_TARGET.member,
                  userId: user.id,
                },
                event: CHAT_THREAD_SHARE_EVENT.left,
                role: { old: deleted.role, new: null },
                ended,
              }),
            );
            return { type: "left", ended };
          }),
      );

    // A participant who can no longer read the thread (a matter it draws on
    // or is pinned to is lost to them) no longer passes its row policies:
    // their share and what they left in flight go together on the system
    // connection, by the same routine, so a failure leaves both for a
    // retry. So does a share made `cowork` while a view reader left. Only
    // the share naming the caller is touched; the entry names no matter.
    const leaveUnreadable = async () =>
      await Result.tryPromise(
        async () =>
          await withChatRunPings(
            async (pings) =>
              await endChatThreadCoworkAsSystem(
                async (tx): Promise<LeaveAttempt | undefined> => {
                  await lockChatThreadForHistoryRewrite({
                    organizationId,
                    threadId,
                    tx,
                  });
                  const deleted = (
                    await tx
                      .delete(chatThreadShares)
                      .where(share)
                      .returning({ role: chatThreadShares.role })
                  ).at(0);
                  if (deleted === undefined) {
                    return undefined;
                  }
                  const ended = await endInFlightCoworkOnTx({
                    of: { type: "member", userId: user.id },
                    organizationId,
                    pings,
                    threadId,
                    tx,
                  });
                  await recordAuditEvent(
                    tx,
                    shareAuditEvent({
                      threadId,
                      workspaceId: null,
                      target: {
                        type: CHAT_THREAD_SHARE_TARGET.member,
                        userId: user.id,
                      },
                      event: CHAT_THREAD_SHARE_EVENT.left,
                      role: { old: deleted.role, new: null },
                      ended,
                    }),
                  );
                  return { type: "left", ended };
                },
              ),
          ),
      );

    // A share made `cowork` between the read and the delete leaves by the
    // system routine too, which ends their work under the thread lock
    // whatever their role is by then.
    let attempt = yield* Result.await(leaveReadable());
    if (attempt.type === "unreadable" || attempt.type === "role-changed") {
      const left = yield* Result.await(leaveUnreadable());
      if (left === undefined) {
        return Result.err(notParticipantError());
      }
      attempt = left;
    }
    broadcastToUser(user.id, organizationId, chatThreadsChangedRealtimeEvent());
    await announceEndedInFlight({
      ended: attempt.type === "left" ? attempt.ended : undefined,
      organizationId,
      threadId,
      userId: user.id,
    });
    return Result.ok({ left: true });
  },
);

export default leaveChatThread;
