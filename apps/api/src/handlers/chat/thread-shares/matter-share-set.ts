import { Result } from "better-result";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  CHAT_THREAD_SHARE_REFUSAL_CODE,
  CHAT_THREAD_SHARE_TARGET,
} from "@stll/api-contract/chat-thread-shares";

import { abortableTx, abortTransaction } from "@/api/db/safe-db";
import { chatThreads, chatThreadShares } from "@/api/db/schema";
import {
  announceEndedInFlight,
  CHAT_THREAD_SHARE_EVENT,
  endInFlightCoworkOnTx,
  lockOwnedThreadOnTx,
  matterShareOf,
  participantRoleSchema,
  refuseCoworkOnComputerOnTx,
  refuseFirstShareWhileTurnRunsOnTx,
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
  body: v.object({ role: participantRoleSchema }),
  aggregateMutation: { type: "aggregate", aggregates: ["chatThread"] },
  realtime: noResourceSetUpdates(
    "Covers everyone who can open the matter, now or later; their chat lists pick it up on their next read.",
  ),
} satisfies HandlerConfig;

/**
 * Share one of the caller's own matter threads with everyone who can open its
 * matter. Whoever gains or loses the matter gains or loses the thread with
 * it; the data-scope check of every matter the thread draws on still applies
 * to each reader. Setting the role the share already holds changes nothing
 * and records nothing; changing it is recorded, and taking co-working from
 * the matter ends what those who lose it left in flight.
 */
const setChatThreadMatterShare = createSafeRootHandler(
  config,
  async function* ({
    body: { role },
    params: { threadId },
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    const organizationId = session.activeOrganizationId;
    const set = yield* Result.await(
      withChatRunPings(
        async (pings) =>
          await abortableTx(safeDb, async (tx) => {
            const owned = await lockOwnedThreadOnTx({
              tx,
              threadId,
              organizationId,
              userId: user.id,
            });
            const { workspaceId } = owned;
            if (workspaceId === null) {
              abortTransaction(
                new HandlerError({
                  status: 400,
                  code: CHAT_THREAD_SHARE_REFUSAL_CODE.threadHasNoMatter,
                  message:
                    "This chat belongs to no matter, so it cannot be shared with one. Share it with named colleagues instead.",
                }),
              );
            }
            const current = (
              await tx
                .select({ role: chatThreadShares.role })
                .from(chatThreadShares)
                .where(matterShareOf({ threadId, organizationId }))
                .limit(1)
            ).at(0);
            refuseCoworkOnComputerOnTx(owned, role);
            if (current !== undefined) {
              if (current.role === role) {
                return { workspaceId, role, ended: undefined };
              }
              await tx
                .update(chatThreadShares)
                .set({ role })
                .where(matterShareOf({ threadId, organizationId }));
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
                  workspaceId,
                  target: { type: CHAT_THREAD_SHARE_TARGET.matter },
                  event: CHAT_THREAD_SHARE_EVENT.roleChanged,
                  role: { old: current.role, new: role },
                  ended,
                }),
              );
              return { workspaceId, role, ended };
            }
            await refuseFirstShareWhileTurnRunsOnTx({ threadId, tx });
            await tx.insert(chatThreadShares).values({
              threadId,
              organizationId,
              targetKind: CHAT_THREAD_SHARE_TARGET.matter,
              workspaceId,
              role,
              invitedByUserId: user.id,
            });
            // A share changes the thread, so it adopts a thread its creating send
            // has not adopted yet: that send's disconnect compensation then leaves
            // the thread, and this share, in place.
            await tx
              .update(chatThreads)
              .set({
                rollbackToken: null,
                updatedAt: sql`${chatThreads.updatedAt}`,
              })
              .where(
                and(
                  eq(chatThreads.id, threadId),
                  eq(chatThreads.organizationId, organizationId),
                  eq(chatThreads.userId, user.id),
                  isNotNull(chatThreads.rollbackToken),
                ),
              );
            await recordAuditEvent(
              tx,
              shareAuditEvent({
                threadId,
                workspaceId,
                target: { type: CHAT_THREAD_SHARE_TARGET.matter },
                event: CHAT_THREAD_SHARE_EVENT.shared,
                role: { old: null, new: role },
              }),
            );
            return { workspaceId, role, ended: undefined };
          }),
      ),
    );
    await announceEndedInFlight({
      ended: set.ended,
      organizationId,
      threadId,
      userId: user.id,
    });
    return Result.ok({ workspaceId: set.workspaceId, role: set.role });
  },
);

export default setChatThreadMatterShare;
