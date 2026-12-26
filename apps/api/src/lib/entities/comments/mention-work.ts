import { Result } from "better-result";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { NOTIFICATION_KIND } from "@stll/api-contract/notifications";

import { member, user } from "@/api/db/auth-schema";
import { commentMentions, comments, entities } from "@/api/db/schema";
import { defineOwedWork, startOwedWork } from "@/api/lib/idempotency/owed-work";
import { fanOutNotifications } from "@/api/lib/notifications/notifications";
import type { NewNotification } from "@/api/lib/notifications/notifications";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { memberReachesMatterSql } from "@/api/lib/workspaces/authorized-workspace-ids";

/** What one write of a comment owes the people it newly named, if any. */
export type OwedCommentMentions = { writeId: string } | null;

/**
 * Tells the people a task comment names, once each. Only those it still names
 * and who can still open the matter; the key names the comment, so an edit
 * tells nobody twice. A mention names its author, so one who left the
 * organization mentions nobody.
 */
export const taskCommentMentionWork = defineOwedWork(
  "task_comment_mention",
  async (owed, db) => {
    const { organizationId } = owed;
    const { commentId, userIds, workspaceId } = owed.payload;
    const author = alias(member, "author");
    const authorUser = alias(user, "author_user");
    // bounded: one comment's mentions, capped where it is written.
    const named = await db
      .selectDistinct({
        actorName: authorUser.name,
        taskId: entities.id,
        userId: member.userId,
      })
      .from(commentMentions)
      .innerJoin(comments, eq(comments.id, commentMentions.commentId))
      .innerJoin(entities, eq(entities.id, comments.entityId))
      .innerJoin(
        author,
        and(
          eq(author.userId, comments.authorId),
          eq(author.organizationId, organizationId),
        ),
      )
      .innerJoin(authorUser, eq(authorUser.id, author.userId))
      .innerJoin(
        member,
        and(
          eq(member.userId, commentMentions.userId),
          eq(member.organizationId, organizationId),
        ),
      )
      .innerJoin(user, eq(user.id, member.userId))
      .where(
        and(
          eq(commentMentions.commentId, commentId),
          eq(commentMentions.workspaceId, workspaceId),
          eq(comments.workspaceId, workspaceId),
          inArray(commentMentions.userId, userIds),
          isNull(user.deletedAt),
          memberReachesMatterSql(
            { organizationId: member.organizationId, userId: member.userId },
            workspaceId,
          ),
        ),
      );
    await fanOutNotifications(
      named.map((person): NewNotification => ({
        kind: NOTIFICATION_KIND.MENTION,
        metadata: { actorName: person.actorName },
        entityType: "task",
        entityId: person.taskId,
        workspaceId,
        commentId,
        organizationId,
        userId: brandPersistedUserId(person.userId),
        idempotencyKey: `mention:${commentId}`,
      })),
      db,
    );
    return Result.ok();
  },
);

/** Starts the recorded news once its comment has committed. */
export const startCommentMentions = (owed: OwedCommentMentions): void => {
  if (owed !== null) {
    startOwedWork(taskCommentMentionWork, { sourceId: owed.writeId });
  }
};
