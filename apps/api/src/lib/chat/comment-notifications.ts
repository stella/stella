import { Result } from "better-result";
import {
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  NOTIFICATION_ENTITY_TYPE,
  NOTIFICATION_KIND,
} from "@stll/api-contract/notifications";

import { member, user } from "@/api/db/auth-schema";
import {
  chatThreads,
  chatThreadShares,
  commentMentions,
  comments,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import {
  memberOpensChats,
  memberReadsChatThreadSql,
} from "@/api/lib/db/chat-thread-people";
import { defineOwedWork } from "@/api/lib/idempotency/owed-work";
import { fanOutNotifications } from "@/api/lib/notifications/notifications";
import type { NewNotification } from "@/api/lib/notifications/notifications";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import type { SchedulerDb } from "@/api/lib/scheduler/types";

/**
 * Whom a comment in a chat, or a share of one, is news to. Who may read the
 * chat is asked again here, in the statement that finds the people, so someone
 * who lost it since is not told.
 */

type CommentScope = {
  commentId: SafeId<"comment">;
  organizationId: SafeId<"organization">;
};

/** The comment with its chat and author; null once either is gone. */
const readChatComment = async (
  db: Pick<SchedulerDb, "select">,
  { commentId, organizationId }: CommentScope,
) => {
  const written = await db
    .select({
      actorId: member.userId,
      actorName: user.name,
      ownerId: chatThreads.userId,
      threadId: chatThreads.id,
      workspaceId: chatThreads.workspaceId,
    })
    .from(comments)
    .innerJoin(
      chatThreads,
      and(
        eq(chatThreads.id, comments.threadId),
        eq(chatThreads.organizationId, organizationId),
      ),
    )
    .innerJoin(
      member,
      and(
        eq(member.userId, comments.authorId),
        eq(member.organizationId, organizationId),
      ),
    )
    .innerJoin(user, eq(user.id, member.userId))
    .where(eq(comments.id, commentId))
    .limit(1);
  return written.at(0) ?? null;
};

/** The active members of the organization who read the thread now. */
const readersOf = (
  organizationId: SafeId<"organization">,
  threadId: SafeId<"chatThread">,
) =>
  and(
    eq(member.organizationId, organizationId),
    isNull(user.deletedAt),
    memberOpensChats(),
    eq(chatThreads.id, threadId),
    memberReadsChatThreadSql({ organizationId, userId: member.userId }),
  );

/**
 * Tells the people a comment in a chat names, once each: only those it still
 * names. The key names the comment, so an edit tells nobody twice.
 */
export const chatCommentMentionWork = defineOwedWork(
  "chat_comment_mention",
  async (owed, db) => {
    const {
      organizationId,
      payload: { commentId, userIds },
    } = owed;
    const comment = await readChatComment(db, { commentId, organizationId });
    if (comment === null) {
      return Result.ok();
    }
    const { actorId, actorName, threadId, workspaceId } = comment;
    // bounded: one comment's mentions, capped where it is written.
    const named = await db
      .selectDistinct({ userId: member.userId })
      .from(commentMentions)
      .innerJoin(member, eq(member.userId, commentMentions.userId))
      .innerJoin(user, eq(user.id, member.userId))
      .innerJoin(chatThreads, eq(chatThreads.organizationId, organizationId))
      .where(
        and(
          eq(commentMentions.commentId, commentId),
          inArray(commentMentions.userId, userIds),
          ne(member.userId, actorId),
          readersOf(organizationId, threadId),
        ),
      );
    await fanOutNotifications(
      named.map((person): NewNotification => ({
        kind: NOTIFICATION_KIND.MENTION,
        metadata: { actorName },
        entityType: NOTIFICATION_ENTITY_TYPE.CHAT_THREAD,
        entityId: threadId,
        commentId,
        workspaceId,
        organizationId,
        userId: brandPersistedUserId(person.userId),
        idempotencyKey: `mention:${commentId}`,
      })),
      db,
    );
    return Result.ok();
  },
);

/**
 * Whom a comment in a chat concerns without naming them: the chat's owner and
 * those who commented on the same message before, whether or not it is still
 * there. Whoever it names is told of the mention instead, and its author
 * never.
 */
export const readChatCommentAudience = async (
  db: Pick<SchedulerDb, "select" | "selectDistinct">,
  { commentId, organizationId }: CommentScope,
) => {
  const comment = await readChatComment(db, { commentId, organizationId });
  if (comment === null) {
    return null;
  }
  const { actorId, ownerId, threadId } = comment;
  const earlier = alias(comments, "earlier");
  const written = alias(comments, "written");
  const commentedBefore = db
    .select({ userId: earlier.authorId })
    .from(written)
    .innerJoin(
      earlier,
      and(
        eq(earlier.threadId, written.threadId),
        eq(earlier.messageId, written.messageId),
      ),
    )
    .where(
      and(
        eq(written.id, commentId),
        isNotNull(earlier.authorId),
        // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- column-to-column comparison evaluated in Postgres; no JS Date is bound
        sql`(${earlier.createdAt}, ${earlier.id}) < (${written.createdAt}, ${written.id})`,
      ),
    );
  const named = db
    .select({ userId: commentMentions.userId })
    .from(commentMentions)
    .where(eq(commentMentions.commentId, commentId));
  // bounded: the organization's membership limit caps its members.
  const people = await db
    .select({ userId: member.userId })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .innerJoin(chatThreads, eq(chatThreads.organizationId, organizationId))
    .where(
      and(
        readersOf(organizationId, threadId),
        ne(member.userId, actorId),
        notInArray(member.userId, named),
        // sql-perf-allow: bounded by one thread and the organization membership limit
        sql`(${member.userId} = ${ownerId} OR ${member.userId} IN (${commentedBefore}))`,
      ),
    );
  return {
    ...comment,
    userIds: people.map((person) => brandPersistedUserId(person.userId)),
  };
};

/** Tells them, once each: work that runs again finds the same key. */
export const chatCommentWork = defineOwedWork(
  "chat_comment",
  async (owed, db) => {
    const {
      organizationId,
      payload: { commentId },
    } = owed;
    const audience = await readChatCommentAudience(db, {
      commentId,
      organizationId,
    });
    if (audience === null) {
      return Result.ok();
    }
    const { actorName, threadId, userIds, workspaceId } = audience;
    await fanOutNotifications(
      userIds.map((userId: SafeId<"user">): NewNotification => ({
        kind: NOTIFICATION_KIND.CHAT_COMMENT,
        metadata: { actorName },
        entityType: NOTIFICATION_ENTITY_TYPE.CHAT_THREAD,
        entityId: threadId,
        commentId,
        workspaceId,
        organizationId,
        userId,
        idempotencyKey: `comment:${commentId}`,
      })),
      db,
    );
    return Result.ok();
  },
);

/**
 * Tells one person that a chat was shared with them by name. A share with a
 * whole matter tells nobody, and a share ended since is no news.
 */
export const chatSharedWork = defineOwedWork(
  "chat_shared",
  async (owed, db) => {
    const {
      organizationId,
      payload: { shareId },
    } = owed;
    const inviter = alias(user, "inviter");
    const shared = await db
      .select({
        actorName: inviter.name,
        threadId: chatThreads.id,
        userId: member.userId,
        workspaceId: chatThreads.workspaceId,
      })
      .from(chatThreadShares)
      .innerJoin(chatThreads, eq(chatThreads.id, chatThreadShares.threadId))
      .innerJoin(inviter, eq(inviter.id, chatThreadShares.invitedByUserId))
      .innerJoin(member, eq(member.userId, chatThreadShares.userId))
      .innerJoin(user, eq(user.id, member.userId))
      .where(
        and(
          eq(chatThreadShares.id, shareId),
          eq(chatThreadShares.organizationId, organizationId),
          eq(member.organizationId, organizationId),
          isNull(user.deletedAt),
          memberOpensChats(),
          memberReadsChatThreadSql({ organizationId, userId: member.userId }),
        ),
      )
      .limit(1);
    await fanOutNotifications(
      shared.map((share) => ({
        kind: NOTIFICATION_KIND.CHAT_SHARED,
        metadata: { actorName: share.actorName },
        entityType: NOTIFICATION_ENTITY_TYPE.CHAT_THREAD,
        entityId: share.threadId,
        workspaceId: share.workspaceId,
        organizationId,
        userId: brandPersistedUserId(share.userId),
        idempotencyKey: `chat-shared:${shareId}`,
      })),
      db,
    );
    return Result.ok();
  },
);
