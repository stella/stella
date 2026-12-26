import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { NOTIFICATION_KIND } from "@stll/api-contract/notifications";

import { member } from "@/api/db/auth-schema";
import { legalListItemComments } from "@/api/db/schema";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { defineOwedWork } from "@/api/lib/idempotency/owed-work";
import {
  fanOutNotifications,
  type NewNotification,
  resolveMentionTargets,
} from "@/api/lib/notifications/notifications";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";

/** Tells the colleagues a list comment mentions, once each. */
export const commentMentionWork = defineOwedWork(
  "list_comment_mention",
  async (owed, db) => {
    const { commentId, workspaceId } = owed.payload;
    const rows = await withAggregateTransaction(
      db,
      async (tx): Promise<NewNotification[]> => {
        // A mention names its author, so one who left mentions nobody.
        const [comment] = await tx
          .select({
            body: legalListItemComments.body,
            itemEntityId: legalListItemComments.itemEntityId,
            authorId: member.userId,
          })
          .from(legalListItemComments)
          .innerJoin(
            member,
            and(
              eq(member.userId, legalListItemComments.authorId),
              eq(member.organizationId, owed.organizationId),
            ),
          )
          .where(
            and(
              eq(legalListItemComments.id, commentId),
              eq(legalListItemComments.workspaceId, workspaceId),
            ),
          )
          .limit(1);
        if (comment === undefined) {
          return [];
        }
        const mentions = await resolveMentionTargets(tx, {
          actorUserId: brandPersistedUserId(comment.authorId),
          organizationId: owed.organizationId,
          text: comment.body,
          workspaceId,
        });
        return mentions.userIds.map((mentioned) => ({
          kind: NOTIFICATION_KIND.MENTION,
          metadata: { actorName: mentions.actorName },
          entityType: "entity",
          entityId: comment.itemEntityId,
          workspaceId,
          // Read from the former list comments, not from `comments`.
          commentId: null,
          organizationId: owed.organizationId,
          userId: mentioned,
          idempotencyKey: `mention:${commentId}`,
        }));
      },
    );
    await fanOutNotifications(rows, db);
    return Result.ok();
  },
);
