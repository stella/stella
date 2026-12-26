import { panic } from "better-result";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";

import { CHAT_THREAD_SHARE_TARGET } from "@stll/api-contract/chat-thread-shares";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { ORGANIZATION_ROLE_NAMES } from "@stll/auth-model";
import { roleGrantsAction } from "@stll/permissions/role-grants";

import { member, user } from "@/api/db/auth-schema";
import { chatThreads, chatThreadShares, workspaces } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { readBounded } from "@/api/lib/db/read-bounded";
import { LIMITS } from "@/api/lib/limits";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { memberReachesMatterSql } from "@/api/lib/workspaces/authorized-workspace-ids";

/**
 * Who may read a chat thread, asked about a named member rather than the
 * caller: whom a comment in it can name, and who is told of one. No member's
 * connection can answer, since a participant sees only the share that names
 * them. It states what row security asks of the reader themself
 * (`chatDerivedThreadReadCheck`), which `chat-thread-people.db.test.ts` holds
 * it to.
 */

/** A member whose role opens chats: an outside collaborator's opens none. */
export const memberOpensChats = (): SQL =>
  inArray(
    member.role,
    ORGANIZATION_ROLE_NAMES.filter((role) =>
      roleGrantsAction(role, "chat", "create"),
    ),
  );

type ThreadMember = {
  organizationId: SafeId<"organization">;
  userId: SQLWrapper;
};

// A matter being deleted is no longer reached here, as in the row policy; a
// null id reaches nothing.
const reachesEvery = (
  { organizationId, userId }: ThreadMember,
  matterIds: SQLWrapper,
): SQL => sql`NOT EXISTS (
  SELECT 1 FROM pg_catalog.unnest(${matterIds}) AS needed(workspace_id)
  WHERE (
    ${memberReachesMatterSql({ organizationId, userId }, sql`needed.workspace_id`)}
    AND EXISTS (
      SELECT 1 FROM ${workspaces} kept
      WHERE kept.id = needed.workspace_id
        AND kept.status <> ${WORKSPACE_STATUS.deleting}
    )
  ) IS NOT TRUE
)`;

/** The thread names this member, through a share or as its owner. */
// sql-perf-allow: bounded by one thread id per caller; the share probe seeks chat_thread_shares_target_key
const namedOnThread = ({ userId }: ThreadMember): SQL => sql`(
  ${chatThreads.userId} = ${userId}
  OR EXISTS (
    SELECT 1 FROM ${chatThreadShares} named
    WHERE named.thread_id = ${chatThreads.id}
      AND named.organization_id = ${chatThreads.organizationId}
      AND named.target_kind = ${CHAT_THREAD_SHARE_TARGET.member}
      AND named.user_id = ${userId}
  )
)`;

/** Whether the member reads the `chat_threads` row in the enclosing statement. */
// sql-perf-allow: bounded by one thread id per caller; the share probes seek chat_thread_shares_target_key
export const memberReadsChatThreadSql = (reader: ThreadMember): SQL<boolean> =>
  sql<boolean>`(
    ${chatThreads.organizationId} = ${reader.organizationId}
    AND (
      ${namedOnThread(reader)}
      OR EXISTS (
        SELECT 1 FROM ${chatThreadShares} matter_share
        WHERE matter_share.thread_id = ${chatThreads.id}
          AND matter_share.organization_id = ${chatThreads.organizationId}
          AND matter_share.target_kind = ${CHAT_THREAD_SHARE_TARGET.matter}
          AND matter_share.workspace_id = ${chatThreads.workspaceId}
      )
    )
    AND (
      ${chatThreads.workspaceId} IS NULL
      OR ${memberReachesMatterSql(reader, chatThreads.workspaceId)}
    )
    AND ${reachesEvery(reader, chatThreads.dataWorkspaceIds)}
    AND (
      ${chatThreads.userId} = ${reader.userId}
      OR ${reachesEvery(reader, chatThreads.contextMatterIds)}
    )
  )`;

/**
 * Whom the thread's owner may share it with: in a matter, who can open the
 * matter (sharing itself then refuses someone who lacks another matter the
 * chat draws on, naming it); outside one, who can open every such matter.
 */
const shareableWith = (person: ThreadMember): SQL =>
  sql`CASE WHEN ${chatThreads.workspaceId} IS NULL
    THEN ${reachesEvery(person, chatThreads.dataWorkspaceIds)}
      AND ${reachesEvery(person, chatThreads.contextMatterIds)}
    ELSE ${memberReachesMatterSql(person, chatThreads.workspaceId)}
  END`;

type ReadChatThreadPeopleOptions = {
  organizationId: SafeId<"organization">;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
  /** Only these people, where a write checks the ones it names. */
  userIds?: readonly string[];
  /** Who is asking; nobody is listed to someone who cannot read the thread. */
  viewerId: SafeId<"user">;
};

/**
 * The people a comment in the thread can name: whoever reads it now, and for
 * its owner also whom they could share it with (`readsThread` false). Only
 * people whose role opens chats.
 */
export const readChatThreadPeopleOnTx = async ({
  organizationId,
  threadId,
  tx,
  userIds,
  viewerId,
}: ReadChatThreadPeopleOptions) => {
  const person = { organizationId, userId: member.userId };
  const readsThread = memberReadsChatThreadSql(person);
  const read = await readBounded(
    tx
      .select({
        userId: member.userId,
        name: user.name,
        email: user.email,
        image: user.image,
        readsThread,
      })
      .from(chatThreads)
      .innerJoin(member, eq(member.organizationId, organizationId))
      .innerJoin(user, eq(user.id, member.userId))
      .where(
        and(
          eq(chatThreads.id, threadId),
          eq(chatThreads.organizationId, organizationId),
          memberReadsChatThreadSql({
            organizationId,
            userId: sql`${viewerId}::text`,
          }),
          memberOpensChats(),
          isNull(user.deletedAt),
          userIds === undefined
            ? undefined
            : inArray(member.userId, [...userIds]),
          // sql-perf-allow: bounded by one thread and the organization membership limit
          or(
            readsThread,
            and(eq(chatThreads.userId, viewerId), shareableWith(person)),
          ),
        ),
      )
      .orderBy(asc(user.name), asc(member.userId)),
    LIMITS.organizationMembersCount,
  );
  return read.type === "overflow"
    ? panic("Organization members exceed the membership limit")
    : read.rows;
};

/**
 * Everyone who reads the thread now, so a change beside it reaches their open
 * chats. Ids only; each of them reads again under their own row policies.
 */
export const readChatThreadReadersOnTx = async ({
  organizationId,
  threadId,
  tx,
}: Pick<
  ReadChatThreadPeopleOptions,
  "organizationId" | "threadId" | "tx"
>): Promise<SafeId<"user">[]> => {
  const read = await readBounded(
    tx
      .select({ userId: member.userId })
      .from(chatThreads)
      .innerJoin(member, eq(member.organizationId, organizationId))
      .innerJoin(user, eq(user.id, member.userId))
      .where(
        and(
          eq(chatThreads.id, threadId),
          memberOpensChats(),
          isNull(user.deletedAt),
          memberReadsChatThreadSql({ organizationId, userId: member.userId }),
        ),
      )
      .orderBy(asc(member.userId)),
    LIMITS.organizationMembersCount,
  );
  return read.type === "overflow"
    ? panic("Organization members exceed the membership limit")
    : read.rows.map((row) => brandPersistedUserId(row.userId));
};
