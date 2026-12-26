import { eq } from "drizzle-orm";

import { commentMentions, comments } from "@/api/db/schema";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { withTaskWorkflow } from "@/api/tests/helpers/task-workflow";

type TaskFixture = Parameters<Parameters<typeof withTaskWorkflow>[1]>[0];

/**
 * Two comments on one task, each naming the same person: one by the signed-in
 * user, one whose author's account is gone.
 */
export const storedTaskComments = async ({
  context,
  database,
  scopedDb,
  userId,
  workspaceId,
  writable,
}: TaskFixture) => {
  const taskId = writable.task.id;
  const seed = async (authorId: typeof userId | null, body: string) => {
    const comment = {
      id: createSafeId<"comment">(),
      entityId: taskId,
      authorId,
      body,
    };
    const mention = { commentId: comment.id, userId, start: 0, end: 4 };
    // Seeded as the table owner: nobody signed in may write as someone else.
    await database.insert(comments).values({ workspaceId, ...comment });
    await database.insert(commentMentions).values({
      id: createSafeId<"commentMention">(),
      workspaceId,
      ...mention,
    });
    return { comment, mention };
  };
  const own = await seed(userId, "@Eva please check the cap.");
  const other = await seed(null, "@Eva has the signed copy.");
  return {
    own,
    other,
    changed: { action: AUDIT_ACTION.UPDATE, resourceId: taskId, userId },
    place: (method: "PATCH" | "DELETE", commentId: SafeId<"comment">) => ({
      ...context(
        new Request(
          `https://example.test/v1/tasks/${workspaceId}/${taskId}/comments/${commentId}`,
          { method },
        ),
        "/v1/tasks/:workspaceId/:taskId/comments/:commentId",
      ),
      params: { workspaceId, taskId, commentId },
    }),
    read: async () =>
      await scopedDb(async (tx) => ({
        comments: new Set(
          await tx
            .select({
              id: comments.id,
              entityId: comments.entityId,
              authorId: comments.authorId,
              body: comments.body,
            })
            .from(comments)
            .where(eq(comments.workspaceId, workspaceId)),
        ),
        mentions: new Set(
          await tx
            .select({
              commentId: commentMentions.commentId,
              userId: commentMentions.userId,
              start: commentMentions.start,
              end: commentMentions.end,
            })
            .from(commentMentions)
            .where(eq(commentMentions.workspaceId, workspaceId)),
        ),
      })),
  };
};
