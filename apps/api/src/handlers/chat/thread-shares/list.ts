import { panic, Result } from "better-result";
import { and, asc, eq, inArray } from "drizzle-orm";

import {
  CHAT_THREAD_PARTICIPANTS_MAX,
  CHAT_THREAD_SHARE_TARGET,
  type ChatThreadMatterShare,
  type ChatThreadParticipant,
} from "@stll/api-contract/chat-thread-shares";

import { member, user as authUser } from "@/api/db/auth-schema";
import { abortableTx } from "@/api/db/safe-db";
import { chatThreadShares, workspaces } from "@/api/db/schema";
import {
  matterShareOf,
  readOwnedThreadOnTx,
  requiredShareMatterIds,
  threadParams,
} from "@/api/handlers/chat/thread-shares/shared";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { readBounded } from "@/api/lib/db/read-bounded";
import type { AssertNoExtraFields } from "@/api/lib/projection-totality";
import { visibleWorkspaceSql } from "@/api/lib/workspaces/visible-workspace-sql";

const config = {
  effect: "unverified",
  contract: "patch",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: { type: "internal", reason: "chat_thread_ui" },
  params: threadParams,
} satisfies HandlerConfig;

/**
 * Whom one of the caller's own threads is shared with: the named colleagues
 * still in the organization, oldest share first, and the share with its
 * matter, if any.
 */
const listChatThreadShares = createSafeRootHandler(
  config,
  async function* ({ params: { threadId }, safeDb, session, user }) {
    const organizationId = session.activeOrganizationId;
    const { participants, matterShare, requiredMatters } = yield* Result.await(
      abortableTx(safeDb, async (tx) => {
        const owned = await readOwnedThreadOnTx({
          tx,
          threadId,
          organizationId,
          userId: user.id,
        });
        const named = await readBounded(
          tx
            .select({
              userId: authUser.id,
              name: authUser.name,
              email: authUser.email,
              role: chatThreadShares.role,
              invitedByUserId: chatThreadShares.invitedByUserId,
              createdAt: chatThreadShares.createdAt,
            })
            .from(chatThreadShares)
            .innerJoin(authUser, eq(authUser.id, chatThreadShares.userId))
            .innerJoin(
              member,
              and(
                eq(member.userId, authUser.id),
                eq(member.organizationId, organizationId),
              ),
            )
            .where(
              and(
                eq(chatThreadShares.threadId, threadId),
                eq(chatThreadShares.organizationId, organizationId),
                eq(
                  chatThreadShares.targetKind,
                  CHAT_THREAD_SHARE_TARGET.member,
                ),
              ),
            )
            .orderBy(asc(chatThreadShares.createdAt), asc(chatThreadShares.id)),
          CHAT_THREAD_PARTICIPANTS_MAX,
        );
        // Sharing refuses a share beyond the cap, so more rows are a bug.
        if (named.type === "overflow") {
          return panic("A chat thread holds more named shares than its cap");
        }
        const matter = (
          await tx
            .select({
              workspaceId: chatThreadShares.workspaceId,
              role: chatThreadShares.role,
              invitedByUserId: chatThreadShares.invitedByUserId,
              createdAt: chatThreadShares.createdAt,
            })
            .from(chatThreadShares)
            .where(matterShareOf({ threadId, organizationId }))
            .limit(1)
        ).at(0);
        // The owner's transaction only returns matters they can still open.
        // Count any missing ones without projecting their identifiers.
        const ids = requiredShareMatterIds(owned);
        const rows =
          ids.length === 0
            ? []
            : await tx
                .select({
                  id: workspaces.id,
                  name: workspaces.name,
                  color: workspaces.color,
                })
                .from(workspaces)
                .where(
                  and(
                    eq(workspaces.organizationId, organizationId),
                    visibleWorkspaceSql(),
                    inArray(workspaces.id, ids),
                  ),
                )
                .limit(ids.length);
        const byId = new Map(rows.map((row) => [row.id, row]));
        const visible = ids
          .map((id) => byId.get(id))
          .filter((row) => row !== undefined);
        return {
          participants: named.rows,
          matterShare: matter,
          requiredMatters: {
            visible,
            unavailableCount: ids.length - visible.length,
          },
        };
      }),
    );
    const projectParticipant = (row: (typeof participants)[number]) => {
      const item = {
        userId: row.userId,
        name: row.name,
        email: row.email,
        role: row.role,
        invitedByUserId: row.invitedByUserId,
        createdAt: row.createdAt.toISOString(),
      };
      return item satisfies AssertNoExtraFields<
        typeof item,
        ChatThreadParticipant
      >;
    };
    const projectMatterShare = (row: NonNullable<typeof matterShare>) => {
      const item = {
        workspaceId: row.workspaceId ?? panic("A matter share names no matter"),
        role: row.role,
        invitedByUserId: row.invitedByUserId,
        createdAt: row.createdAt.toISOString(),
      };
      return item satisfies AssertNoExtraFields<
        typeof item,
        ChatThreadMatterShare
      >;
    };
    return Result.ok({
      requiredMatters,
      participants: participants.map(projectParticipant),
      matterShare:
        matterShare === undefined ? null : projectMatterShare(matterShare),
    });
  },
);

export default listChatThreadShares;
