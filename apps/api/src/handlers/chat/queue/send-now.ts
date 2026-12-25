import { panic, Result } from "better-result";
import { and, asc, eq, inArray } from "drizzle-orm";

import { chatQueuedMessages, chatTurns } from "@/api/db/schema";
import { stopChatTurnOnTx } from "@/api/handlers/chat/chat-turn-persistence";
import { stopLocalChatTurnRun } from "@/api/handlers/chat/chat-turn-run";
import { CHAT_TURN_PERMISSIONS } from "@/api/handlers/chat/chat-turn-state";
import {
  lockQueueThreadOnTx,
  moveQueuedChatMessageOnTx,
} from "@/api/handlers/chat/queue/chat-queue-store";
import {
  chatQueuedMessageParams,
  chatThreadNotFound,
  notQueuedMessageSender,
  queuedMessageNotFound,
  queuedMessageSent,
} from "@/api/handlers/chat/queue/shared";
import { mayActOnChatThread } from "@/api/handlers/chat/thread-shares/actor";
import { QUEUE_READING_ROLES } from "@/api/handlers/chat/thread-shares/reader-view";
import { othersTurnStopAuditEvent } from "@/api/handlers/chat/thread-shares/shared";
import { detached } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { announceChatQueueChange } from "@/api/lib/chat/chat-queue-announcement";
import { ringChatQueue } from "@/api/lib/chat/chat-queue-doorbell";
import { withChatRunPings } from "@/api/lib/chat/chat-run-pings";
import {
  releaseChatQueueOnTx,
  resetComputerWaitsOnTx,
  wasSentOnTx,
} from "@/api/lib/db/chat-queue-gate";

const config = {
  effect: "write",
  contract: "patch",
  permissions: CHAT_TURN_PERMISSIONS,
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "assistant_chat" },
  description:
    "Send a queued message next, now: it moves to the front and the queue " +
    "is released. A turn that runs is stopped; a turn that waits on you " +
    "(a question, an approval) is ended and replaced by this message.",
  params: chatQueuedMessageParams,
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["chatThread"],
  },
} satisfies HandlerConfig;

/**
 * What sending a queued message now does to the thread's turn: none to end,
 * or one stopped. A turn waiting on the member ends in the same transaction;
 * a running one ends once its run stops (`executionId` when this process
 * may tell it directly). Either way the turn's end rings the queue and this
 * message is first, so a lost ring leaves it for the sweep.
 */
type SendNowPlan =
  { type: "next" } | { type: "stop"; executionId: string | null };

const sendQueuedChatMessageNow = createSafeRootHandler(
  config,
  async function* ({
    params: { messageId, threadId },
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    const outcome = yield* Result.await(
      withChatRunPings(
        async (pings) =>
          await safeDb(async (tx) => {
            const thread = await lockQueueThreadOnTx({
              organizationId: session.activeOrganizationId,
              threadId,
              tx,
              userId: user.id,
            });
            if (thread === undefined) {
              return { type: "no-thread" } as const;
            }
            const queued = await tx
              .select({
                id: chatQueuedMessages.id,
                userId: chatQueuedMessages.userId,
              })
              .from(chatQueuedMessages)
              .where(
                and(
                  eq(chatQueuedMessages.id, messageId),
                  eq(chatQueuedMessages.threadId, threadId),
                ),
              )
              .limit(1);
            if (queued.length === 0) {
              return (await wasSentOnTx({ id: messageId, threadId, tx }))
                ? ({ type: "sent" } as const)
                : ({ type: "not-found" } as const);
            }
            // Only its sender sends a queued message ahead: it stops the
            // running turn, which may be someone else's.
            if (
              !mayActOnChatThread("sendQueuedNow", {
                authorId: queued.at(0)?.userId ?? null,
                callerId: user.id,
                ownerUserId: thread.ownerUserId,
              })
            ) {
              return { type: "not-sender" } as const;
            }
            const first = (
              await tx
                .select({ id: chatQueuedMessages.id })
                .from(chatQueuedMessages)
                .where(eq(chatQueuedMessages.threadId, threadId))
                .orderBy(asc(chatQueuedMessages.position))
                .limit(1)
            ).at(0);
            if (first !== undefined && first.id !== messageId) {
              await moveQueuedChatMessageOnTx({
                beforeId: first.id,
                id: messageId,
                threadId,
                tx,
              });
            }
            await resetComputerWaitsOnTx({ messageId, threadId, tx });
            await releaseChatQueueOnTx({ threadId, tx });
            const active = (
              await tx
                .select({ id: chatTurns.id })
                .from(chatTurns)
                .where(
                  and(
                    eq(chatTurns.threadId, threadId),
                    inArray(chatTurns.status, [
                      "running",
                      "awaiting-user",
                      "handed-over",
                    ]),
                  ),
                )
                .limit(1)
            ).at(0);
            if (active === undefined) {
              return { type: "planned", plan: { type: "next" } } as const;
            }
            // Ending a turn that waits on the member is the replacement Send
            // now asks for; it is stored here, so a lost ring or a sender
            // that died still finds this message due.
            const stop = await stopChatTurnOnTx({
              pings,
              threadId,
              tx,
              turnId: active.id,
            });
            const entry =
              stop.type === "not-found"
                ? null
                : othersTurnStopAuditEvent({
                    senderUserId: stop.senderUserId,
                    stoppedBy: user.id,
                    threadId,
                    turnId: active.id,
                    workspaceId: stop.workspaceId,
                  });
            if (entry !== null) {
              await recordAuditEvent(tx, entry);
            }
            const plan: SendNowPlan = {
              type: "stop",
              executionId: stop.type === "requested" ? stop.executionId : null,
            };
            return { type: "planned", plan } as const;
          }),
      ),
    );
    switch (outcome.type) {
      case "no-thread":
        return Result.err(chatThreadNotFound());
      case "not-found":
        return Result.err(queuedMessageNotFound());
      case "sent":
        return Result.err(queuedMessageSent());
      case "not-sender":
        return Result.err(notQueuedMessageSender());
      case "planned":
        break;
      default:
        outcome satisfies never;
        return panic("Unhandled send-now outcome");
    }
    // The message moved first and the hold went, whatever the turn does.
    await announceChatQueueChange({
      organizationId: session.activeOrganizationId,
      roles: QUEUE_READING_ROLES,
      threadIds: [threadId],
      userId: user.id,
    });
    const { plan } = outcome;
    switch (plan.type) {
      case "next":
        ringChatQueue(threadId);
        break;
      case "stop":
        if (plan.executionId !== null) {
          // A run this process produces settles sooner when told directly.
          const { executionId } = plan;
          // loss-ok: the stop is stored on the turn, and its run reads it with
          // the next heartbeat
          detached(
            async () => await stopLocalChatTurnRun(executionId),
            "chat-queue.send-now-stop",
          );
        }
        break;
      default:
        plan satisfies never;
        return panic("Unhandled send-now plan");
    }
    return Result.ok({});
  },
);

// Every queue change locks the member's thread first, the row its turns
// lock, and writes only that thread's queue.

export default sendQueuedChatMessageNow;
