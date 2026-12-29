import { Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { resultTx } from "@/api/db/safe-db";
import { comments } from "@/api/db/schema";
import { taskRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { startCommentMentions } from "@/api/lib/entities/comments/mention-work";
import {
  commentContentEntries,
  writeCommentMentions,
} from "@/api/lib/entities/comments/mentions";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { TASK_COMMENT_AUDIT_CHANGE } from "@/api/lib/tasks/task-change-audit";
import { requireNoHold } from "@/api/lib/workspaces/legal-holds/holds";
import { legalHoldRefusal } from "@/api/lib/workspaces/legal-holds/refusal";

const updateTaskComment = createSafeHandler(
  {
    effect: "write",
    contract: "patch",
    description:
      "Rewrite one of the user's own comments on a task: its body and the " +
      "people it names, both replaced whole. Only people it did not name " +
      "before are told. Anyone else's comment is not found, and a task " +
      "under legal hold is refused.",
    permissions: { comment: ["update"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    aggregateMutation: {
      type: "independent",
      reason:
        "Rewrites one of the caller's own comments and the people it names in one transaction, under the organization's legal hold fence and then the comment's row lock; no aggregate state spans comments.",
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
    body: v.strictObject(commentContentEntries),
  },
  async function* ({
    body,
    params: { commentId, taskId },
    recordAuditEvent,
    safeDb,
    session,
    user,
    workspaceId,
  }) {
    const organizationId = session.activeOrganizationId;
    const mentioned = yield* Result.await(
      resultTx(safeDb, async (tx) => {
        // Before the comment's row lock: a hold keeps the words as they are.
        const hold = await requireNoHold({
          tx,
          organizationId,
          target: { type: "entity", entityId: taskId },
        });
        if (hold.isErr()) {
          return Result.err(legalHoldRefusal(hold.error));
        }
        const changed = await tx
          .update(comments)
          .set({ body: body.body, editedAt: sql`now()` })
          .where(
            and(
              eq(comments.id, commentId),
              eq(comments.entityId, taskId),
              eq(comments.workspaceId, workspaceId),
              eq(comments.authorId, user.id),
            ),
          )
          .returning({ id: comments.id });
        if (changed.length === 0) {
          return Result.err(
            new HandlerError({
              status: 404,
              code: "comment_not_found",
              message: "Comment not found",
            }),
          );
        }
        const named = await writeCommentMentions({
          ...body,
          actorUserId: user.id,
          commentId,
          organizationId,
          tx,
          workspaceId,
        });
        if (Result.isError(named)) {
          return Result.err(named.error);
        }
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
          resourceId: taskId,
          metadata: {
            kind: "task",
            change: TASK_COMMENT_AUDIT_CHANGE.EDITED,
            commentId,
          },
        });
        return Result.ok(named.value);
      }),
    );
    startCommentMentions(mentioned);
    return Result.ok({ id: commentId });
  },
);

export default updateTaskComment;
