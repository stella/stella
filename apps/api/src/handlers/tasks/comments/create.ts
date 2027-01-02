import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { resultTx } from "@/api/db/safe-db";
import { comments, entities } from "@/api/db/schema";
import { taskRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { lockForWrite } from "@/api/lib/db/lock-for-write";
import { taskCommentWork } from "@/api/lib/entities/comments/audience";
import { startCommentMentions } from "@/api/lib/entities/comments/mention-work";
import {
  commentContentEntries,
  writeCommentMentions,
} from "@/api/lib/entities/comments/mentions";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { oweWork, startOwedWork } from "@/api/lib/idempotency/owed-work";
import { TASK_COMMENT_AUDIT_CHANGE } from "@/api/lib/tasks/task-change-audit";
import { listItem } from "@/api/lib/tasks/work-task";

const createTaskComment = createSafeHandler(
  {
    effect: "write",
    contract: "patch",
    idempotency: { type: "replay" },
    description:
      "Comment on a task, for everyone who can open its matter. The body is " +
      "plain text; each entry of mentions names a person by user id and the " +
      "range of their written @name in the body (UTF-16 offsets), and tells " +
      "them. Pick people from tasks.people.list. The people on the task and " +
      "earlier commenters are told of the comment too.",
    permissions: { comment: ["create"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    aggregateMutation: {
      type: "independent",
      reason:
        "Adds one comment and the people it names to one task in one transaction; the foreign key refuses a task deleted meanwhile, and no aggregate state spans comments.",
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
    }),
    body: v.strictObject(commentContentEntries),
  },
  async function* ({
    body,
    params: { taskId },
    recordAuditEvent,
    safeDb,
    session,
    user,
    workspaceId,
  }) {
    const organizationId = session.activeOrganizationId;
    const written = yield* Result.await(
      resultTx(safeDb, async (tx) => {
        // The matter before the task, as a deletion takes them: the comment
        // refers to both.
        await lockForWrite(tx, {
          organizationIds: [],
          workspaceIds: [workspaceId],
        });
        const tasks = await tx
          .select({ id: entities.id })
          .from(entities)
          .where(
            and(
              eq(entities.id, taskId),
              eq(entities.workspaceId, workspaceId),
              listItem(entities),
            ),
          )
          .limit(1);
        if (tasks.length === 0) {
          return Result.err(
            new HandlerError({
              status: 404,
              code: "task_not_found",
              message: "Task not found",
            }),
          );
        }
        const id = createSafeId<"comment">();
        await tx.insert(comments).values({
          id,
          authorId: user.id,
          body: body.body,
          entityId: taskId,
          workspaceId,
        });
        const mentioned = await writeCommentMentions({
          ...body,
          actorUserId: user.id,
          commentId: id,
          organizationId,
          tx,
          workspaceId,
        });
        if (Result.isError(mentioned)) {
          return Result.err(mentioned.error);
        }
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
          resourceId: taskId,
          metadata: {
            kind: "task",
            change: TASK_COMMENT_AUDIT_CHANGE.ADDED,
            commentId: id,
          },
        });
        await oweWork(tx, {
          kind: "task_comment",
          sourceId: id,
          organizationId,
          payload: { commentId: id, workspaceId },
        });
        return Result.ok({ id, mentioned: mentioned.value });
      }),
    );
    startCommentMentions(written.mentioned);
    startOwedWork(taskCommentWork, { sourceId: written.id });
    return Result.ok({ id: written.id });
  },
);

export default createTaskComment;
