import { panic, Result } from "better-result";
import { and, count, eq, inArray, isNotNull, sql } from "drizzle-orm";
import * as v from "valibot";

import { chatThreadsChangedRealtimeEvent } from "@stll/api-contract";
import {
  CHAT_THREAD_PARTICIPANTS_MAX,
  CHAT_THREAD_SHARE_REFUSAL_CODE,
  CHAT_THREAD_SHARE_TARGET,
} from "@stll/api-contract/chat-thread-shares";

import { member, user as authUser } from "@/api/db/auth-schema";
import { abortableTx, abortTransaction } from "@/api/db/safe-db";
import { chatThreads, chatThreadShares, workspaces } from "@/api/db/schema";
import {
  CHAT_THREAD_SHARE_EVENT,
  lockOwnedThreadOnTx,
  participantRoleSchema,
  refuseCoworkOnComputerOnTx,
  refuseFirstShareWhileTurnRunsOnTx,
  shareAuditEvent,
  threadParams,
} from "@/api/handlers/chat/thread-shares/shared";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { userIdSchema } from "@/api/lib/custom-schema";
import { lockMemberAccessRow } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { broadcastToUser } from "@/api/lib/sse";
import { memberReachableMatterIds } from "@/api/lib/workspaces/authorized-workspace-ids";

const config = {
  effect: "write",
  contract: "patch",
  permissions: { chat: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "chat_thread_ui" },
  params: threadParams,
  body: v.object({ userId: userIdSchema, role: participantRoleSchema }),
  aggregateMutation: { type: "aggregate", aggregates: ["chatThread"] },
  realtime: noResourceSetUpdates(
    "Per-person chat lists: the colleague's devices learn of the share from the chat-threads.changed user event this handler sends.",
  ),
} satisfies HandlerConfig;

/**
 * Share one of the caller's own chat threads with a named colleague. The
 * colleague must be a member of the thread's organization and able to open
 * the thread's matter and every matter whose content the thread holds, so
 * the share never shows anyone material they could not open themselves.
 */
const shareChatThread = createSafeRootHandler(
  config,
  async function* ({
    body: { userId: requestedUserId, role },
    params: { threadId },
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    const organizationId = session.activeOrganizationId;
    const inviteeId = brandPersistedUserId(requestedUserId);
    const shared = yield* Result.await(
      abortableTx(safeDb, async (tx) => {
        const owned = await lockOwnedThreadOnTx({
          tx,
          threadId,
          organizationId,
          userId: user.id,
        });
        refuseCoworkOnComputerOnTx(owned, role);
        await refuseFirstShareWhileTurnRunsOnTx({ threadId, tx });
        // After the ownership check, so a participant learns nothing more
        // than that the operation is the owner's.
        if (inviteeId === user.id) {
          abortTransaction(
            new HandlerError({
              status: 400,
              code: CHAT_THREAD_SHARE_REFUSAL_CODE.inviteeIsOwner,
              message:
                "You own this chat already; choose a colleague to share it with.",
            }),
          );
        }

        // Held until commit, so a concurrent removal from the organization
        // waits for this share or makes it fail.
        const membership = await lockMemberAccessRow({
          tx,
          organizationId,
          userId: inviteeId,
          mode: "share",
        });
        if (membership === undefined) {
          abortTransaction(
            new HandlerError({
              status: 400,
              code: CHAT_THREAD_SHARE_REFUSAL_CODE.inviteeNotMember,
              message:
                "This person is not a member of your organization, so the chat cannot be shared with them.",
            }),
          );
        }

        const requiredMatterIds = [
          ...new Set(
            [
              owned.workspaceId,
              ...owned.dataWorkspaceIds,
              ...owned.contextMatterIds,
            ].filter((id) => id !== null),
          ),
        ];
        const reachable = await memberReachableMatterIds(tx, {
          organizationId,
          userId: inviteeId,
          workspaceIds: requiredMatterIds,
        });
        const unreachable = requiredMatterIds.filter(
          (id) => !reachable.has(id),
        );
        if (unreachable.length > 0) {
          const invitee =
            (
              await tx
                .select({ name: authUser.name })
                .from(authUser)
                .innerJoin(
                  member,
                  and(
                    eq(member.userId, authUser.id),
                    eq(member.organizationId, organizationId),
                  ),
                )
                .where(eq(authUser.id, inviteeId))
                .limit(1)
            ).at(0) ?? panic("An organization member has no readable user row");
          const names = await tx
            .select({ id: workspaces.id, name: workspaces.name })
            .from(workspaces)
            .where(inArray(workspaces.id, unreachable))
            .orderBy(workspaces.name)
            .limit(unreachable.length);
          abortTransaction(
            new HandlerError({
              status: 400,
              code: CHAT_THREAD_SHARE_REFUSAL_CODE.inviteeLacksMatterAccess,
              message: `${invitee.name} cannot open ${unreachable.length === 1 ? "a matter" : `${unreachable.length} matters`} this chat draws on (${names.map(({ name }) => name).join(", ")}). Give them access to ${unreachable.length === 1 ? "it" : "them"} first, then share the chat.`,
              // The same matters as data, for a client to word the refusal;
              // the owner reads them, since they pass the thread's scope.
              matters: names,
            }),
          );
        }

        // The thread lock serializes every change to its shares, so the
        // count cannot go stale before the insert.
        const [{ participants } = { participants: 0 }] = await tx
          .select({ participants: count() })
          .from(chatThreadShares)
          .where(
            and(
              eq(chatThreadShares.threadId, threadId),
              eq(chatThreadShares.targetKind, CHAT_THREAD_SHARE_TARGET.member),
            ),
          );
        if (participants >= CHAT_THREAD_PARTICIPANTS_MAX) {
          abortTransaction(
            new HandlerError({
              status: 409,
              code: CHAT_THREAD_SHARE_REFUSAL_CODE.limitReached,
              message: `This chat is shared with ${CHAT_THREAD_PARTICIPANTS_MAX} people already; remove someone before adding another.`,
            }),
          );
        }

        const inserted = (
          await tx
            .insert(chatThreadShares)
            .values({
              threadId,
              organizationId,
              targetKind: CHAT_THREAD_SHARE_TARGET.member,
              userId: inviteeId,
              role,
              invitedByUserId: user.id,
            })
            .onConflictDoNothing()
            .returning({
              createdAt: chatThreadShares.createdAt,
              role: chatThreadShares.role,
            })
        ).at(0);
        if (inserted === undefined) {
          abortTransaction(
            new HandlerError({
              status: 409,
              code: CHAT_THREAD_SHARE_REFUSAL_CODE.alreadyParticipant,
              message: "This chat is already shared with this person.",
            }),
          );
        }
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
            workspaceId: owned.workspaceId,
            target: {
              type: CHAT_THREAD_SHARE_TARGET.member,
              userId: inviteeId,
            },
            event: CHAT_THREAD_SHARE_EVENT.shared,
            role: { old: null, new: inserted.role },
          }),
        );
        return inserted;
      }),
    );

    // After the commit, so the colleague's devices re-read their list.
    broadcastToUser(
      inviteeId,
      organizationId,
      chatThreadsChangedRealtimeEvent(),
    );
    return Result.ok({
      userId: inviteeId,
      role: shared.role,
      createdAt: shared.createdAt.toISOString(),
    });
  },
);

export default shareChatThread;
