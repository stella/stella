import { Result } from "better-result";
import { and, eq, isNull, ne, notInArray, sql } from "drizzle-orm";

import { NOTIFICATION_KIND } from "@stll/api-contract/notifications";

import { member, user } from "@/api/db/auth-schema";
import { commentMentions, comments, entities } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { defineOwedWork } from "@/api/lib/idempotency/owed-work";
import { fanOutNotifications } from "@/api/lib/notifications/notifications";
import type { NewNotification } from "@/api/lib/notifications/notifications";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { peopleOnTask } from "@/api/lib/tasks/assigned";
import { memberReachesMatterSql } from "@/api/lib/workspaces/authorized-workspace-ids";

type TaskCommentAudienceOptions = {
  commentId: SafeId<"comment">;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
};

type TaskCommentAudience = {
  actorName: string;
  taskId: SafeId<"entity">;
  userIds: SafeId<"user">[];
};

/**
 * Whom a comment concerns without naming them: the people on its task and
 * those who commented before it, as far as they can open the matter now.
 * Whoever it names is told of the mention instead. Null once the comment is
 * gone or its author left the organization.
 */
export const readTaskCommentAudience = async (
  db: Pick<Transaction, "select" | "selectDistinct">,
  { commentId, organizationId, workspaceId }: TaskCommentAudienceOptions,
): Promise<TaskCommentAudience | null> => {
  const written = await db
    .select({
      actorId: member.userId,
      actorName: user.name,
      taskId: entities.id,
    })
    .from(comments)
    .innerJoin(entities, eq(entities.id, comments.entityId))
    .innerJoin(
      member,
      and(
        eq(member.userId, comments.authorId),
        eq(member.organizationId, organizationId),
      ),
    )
    .innerJoin(user, eq(user.id, member.userId))
    .where(
      and(eq(comments.id, commentId), eq(comments.workspaceId, workspaceId)),
    )
    .limit(1);
  const comment = written.at(0);
  if (comment === undefined) {
    return null;
  }
  const { actorId, actorName, taskId } = comment;
  const onTask = peopleOnTask(db, { taskId, workspaceId });
  const commented = db
    .select({ userId: comments.authorId })
    .from(comments)
    .where(
      and(
        eq(comments.workspaceId, workspaceId),
        eq(comments.entityId, taskId),
        sql`(${comments.createdAt}, ${comments.id}) < (select b.created_at, b.id from ${comments} b where b.id = ${commentId})`,
      ),
    );
  const named = db
    .select({ userId: commentMentions.userId })
    .from(commentMentions)
    .where(
      and(
        eq(commentMentions.commentId, commentId),
        eq(commentMentions.workspaceId, workspaceId),
      ),
    );
  // bounded: the organization's membership limit caps its members.
  const people = await db
    .select({ userId: member.userId })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(
      and(
        eq(member.organizationId, organizationId),
        isNull(user.deletedAt),
        ne(member.userId, actorId),
        notInArray(member.userId, named),
        sql`${member.userId} in (${onTask} union ${commented})`,
        memberReachesMatterSql(
          { organizationId: member.organizationId, userId: member.userId },
          workspaceId,
        ),
      ),
    );
  return {
    actorName,
    taskId,
    userIds: people.map((person) => brandPersistedUserId(person.userId)),
  };
};

/**
 * Whose inbox a comment may stand in: its audience and whoever it names, as of
 * now. Read before the comment is deleted, which takes its notifications along.
 */
export const readTaskCommentInboxes = async (
  tx: Transaction,
  options: TaskCommentAudienceOptions,
): Promise<Set<SafeId<"user">>> => {
  const audience = await readTaskCommentAudience(tx, options);
  // bounded: LIMITS.mentionTargetsMax caps the people one comment names.
  const named = await tx
    .select({ userId: commentMentions.userId })
    .from(commentMentions)
    .where(
      and(
        eq(commentMentions.commentId, options.commentId),
        eq(commentMentions.workspaceId, options.workspaceId),
      ),
    );
  const inboxes = new Set(
    named.map((person) => brandPersistedUserId(person.userId)),
  );
  // Null once the comment is gone or its author left the organization.
  if (audience !== null) {
    for (const userId of audience.userIds) {
      inboxes.add(userId);
    }
  }
  return inboxes;
};

/**
 * Tells them, once each: the key names the comment, so work that runs again
 * tells nobody twice.
 */
export const taskCommentWork = defineOwedWork(
  "task_comment",
  async (owed, db) => {
    const { organizationId } = owed;
    const { commentId, workspaceId } = owed.payload;
    const audience = await readTaskCommentAudience(db, {
      commentId,
      organizationId,
      workspaceId,
    });
    if (audience === null) {
      return Result.ok();
    }
    const { actorName, taskId, userIds } = audience;
    await fanOutNotifications(
      userIds.map((userId: SafeId<"user">): NewNotification => ({
        kind: NOTIFICATION_KIND.COMMENT,
        metadata: { actorName },
        entityType: "task",
        entityId: taskId,
        workspaceId,
        commentId,
        organizationId,
        userId,
        idempotencyKey: `comment:${commentId}`,
      })),
      db,
    );
    return Result.ok();
  },
);
