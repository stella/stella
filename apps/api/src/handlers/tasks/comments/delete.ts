import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { newNotificationRealtimeEvent } from "@stll/api-contract";

import { resultTx } from "@/api/db/safe-db";
import { comments } from "@/api/db/schema";
import { taskRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { readTaskCommentInboxes } from "@/api/lib/entities/comments/audience";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { broadcastToUser } from "@/api/lib/sse";
import { TASK_COMMENT_AUDIT_CHANGE } from "@/api/lib/tasks/task-change-audit";
import { requireNoHold } from "@/api/lib/workspaces/legal-holds/holds";
import { legalHoldRefusal } from "@/api/lib/workspaces/legal-holds/refusal";

const deleteTaskComment = createSafeHandler(
  {
    effect: "write",
    contract: "patch",
    description:
      "Permanently delete one of the user's own comments on a task. Anyone " +
      "else's comment is not found, and a task under legal hold is refused.",
    permissions: { comment: ["delete"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    aggregateMutation: {
      type: "independent",
      reason:
        "Deletes one of the caller's own comments in one transaction, under the organization's legal hold fence and then the comment's row lock; no aggregate state spans comments.",
    },
    realtime: taskRealtimeUpdates,
    mcp: {
      type: "capability",
      reason: "workspace_schema",
      consumesServices: false,
    },
    params: v.strictObject({
      workspaceId: resourceIdSchema("workspace"),
      taskId: resourceIdSchema("entity"),
      commentId: resourceIdSchema("comment"),
    }),
  },
  async function* ({
    params: { commentId, taskId },
    recordAuditEvent,
    safeDb,
    session,
    user,
    workspaceId,
  }) {
    const inboxes = yield* Result.await(
      resultTx(safeDb, async (tx) => {
        // Before the comment's row lock: a hold keeps the words as they are.
        const hold = await requireNoHold({
          tx,
          organizationId: session.activeOrganizationId,
          target: { type: "entity", entityId: taskId },
        });
        if (hold.isErr()) {
          return Result.err(legalHoldRefusal(hold.error));
        }
        const concerned = await readTaskCommentInboxes(tx, {
          commentId,
          organizationId: session.activeOrganizationId,
          workspaceId,
        });
        const deleted = await tx
          .delete(comments)
          .where(
            and(
              eq(comments.id, commentId),
              eq(comments.entityId, taskId),
              eq(comments.workspaceId, workspaceId),
              eq(comments.authorId, user.id),
            ),
          )
          .returning({ id: comments.id });
        if (deleted.length === 0) {
          return Result.err(
            new HandlerError({
              status: 404,
              code: "comment_not_found",
              message: "Comment not found",
            }),
          );
        }
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
          resourceId: taskId,
          metadata: {
            kind: "task",
            change: TASK_COMMENT_AUDIT_CHANGE.DELETED,
            commentId,
          },
        });
        return Result.ok(concerned);
      }),
    );
    // Its notifications went with it, so their inboxes are read again.
    for (const userId of inboxes) {
      broadcastToUser(
        userId,
        session.activeOrganizationId,
        newNotificationRealtimeEvent(),
      );
    }
    return Result.ok({ id: commentId });
  },
);

export default deleteTaskComment;
