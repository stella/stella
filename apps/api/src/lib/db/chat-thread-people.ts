import { panic } from "better-result";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { CHAT_THREAD_SHARE_TARGET } from "@stll/api-contract/chat-thread-shares";
import type { OrganizationRoleName } from "@stll/auth-model";

import { member, user } from "@/api/db/auth-schema";
import {
  chatThreads,
  chatThreadShares,
  workspaceMembers,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { readBounded } from "@/api/lib/db/read-bounded";
import { LIMITS } from "@/api/lib/limits";
import { memberReachesMatterSql } from "@/api/lib/workspaces/authorized-workspace-ids";

/**
 * Who may read a chat thread, asked about a named member rather than the
 * caller: whom a comment in it can name, and who is told of one. No member's
 * connection can answer, since a participant sees only the share that names
 * them. It states what row security asks of the reader themself
 * (`chatDerivedThreadReadCheck`), which `chat-thread-people.postgres.test.ts`
 * holds it to.
 */

const OUTSIDE_ROLE = "external" satisfies OrganizationRoleName;

type ThreadMember = {
  organizationId: SafeId<"organization">;
  userId: SQLWrapper;
};

const reachesEvery = (
  { organizationId, userId }: ThreadMember,
  matterIds: SQLWrapper,
): SQL => sql`NOT EXISTS (
  SELECT 1 FROM pg_catalog.unnest(${matterIds}) AS needed(workspace_id)
  WHERE NOT ${memberReachesMatterSql({ organizationId, userId }, sql`needed.workspace_id`)}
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
 * its owner also whom they could share it with (`readsThread` false). An
 * outside collaborator is offered only those named on the thread and the
 * assigned members of its matter: commenting must not hand them the firm's
 * directory.
 */
export const readChatThreadPeopleOnTx = async ({
  organizationId,
  threadId,
  tx,
  userIds,
  viewerId,
}: ReadChatThreadPeopleOptions) => {
  const viewer = alias(member, "viewer");
  const person = { organizationId, userId: member.userId };
  const readsThread = memberReadsChatThreadSql(person);
  const assigned = tx
    .select({ one: sql`1` })
    .from(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, chatThreads.workspaceId),
        eq(workspaceMembers.userId, member.userId),
      ),
    );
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
      .innerJoin(
        viewer,
        and(
          eq(viewer.organizationId, organizationId),
          eq(viewer.userId, viewerId),
        ),
      )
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
          isNull(user.deletedAt),
          userIds === undefined
            ? undefined
            : inArray(member.userId, [...userIds]),
          // sql-perf-allow: bounded by one thread and the organization membership limit
          or(
            readsThread,
            and(eq(chatThreads.userId, viewerId), shareableWith(person)),
          ),
          // sql-perf-allow: bounded by one thread and the organization membership limit; the share and assignment probes seek their unique keys
          sql`(${viewer.role} <> ${OUTSIDE_ROLE} OR ${namedOnThread(person)} OR EXISTS (${assigned}))`,
        ),
      )
      .orderBy(asc(user.name), asc(member.userId)),
    LIMITS.organizationMembersCount,
  );
  return read.type === "overflow"
    ? panic("Organization members exceed the membership limit")
    : read.rows;
};
