import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { resultTx } from "@/api/db/safe-db";
import type { SafeDb } from "@/api/db/safe-db";
import { entities } from "@/api/db/schema";
import { taskRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema, userIdSchema } from "@/api/lib/custom-schema";
import { TASK_ASSIGNEE_ROLES } from "@/api/lib/entity-constants";
import type { TaskAssigneeRole } from "@/api/lib/entity-constants";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  lockTaskAssignmentMembers,
  writeTaskAssignments,
} from "@/api/lib/tasks/assignment-membership";
import {
  fileTaskAssignedNotifications,
  taskAssignedNotifications,
} from "@/api/lib/tasks/assignment-notifications";
import type { FileTaskAssignedNotifications } from "@/api/lib/tasks/assignment-notifications";
import { includes } from "@/api/lib/type-guards";

const addAssigneeBodySchema = v.object({
  taskId: resourceIdSchema("entity"),
  userId: userIdSchema,
  role: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(16))),
});

const isTaskAssigneeRole = (value: string): value is TaskAssigneeRole =>
  includes(TASK_ASSIGNEE_ROLES, value);

export type AddAssigneeHandlerProps = {
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
  /** The authenticated caller, who is never notified of their own action. */
  actorUserId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
  body: v.InferOutput<typeof addAssigneeBodySchema>;
  fileNotifications?: FileTaskAssignedNotifications;
};

// Shared task-assignee add logic reused by the HTTP handler and the
// `save_task` MCP tool, so both emit identical audit events.
export const addAssigneeHandler = async function* ({
  safeDb,
  workspaceId,
  actorUserId,
  recordAuditEvent,
  body,
  fileNotifications = fileTaskAssignedNotifications,
}: AddAssigneeHandlerProps) {
  const role = body.role ?? "assignee";
  if (!isTaskAssigneeRole(role)) {
    return Result.err(
      new HandlerError({ status: 400, message: "Invalid assignee role" }),
    );
  }

  const notifications = yield* Result.await(
    resultTx(safeDb, async (tx) => {
      const members = await lockTaskAssignmentMembers({
        tx,
        workspaceId,
        userIds: [body.userId],
      });
      const tasks = await tx
        .select({ id: entities.id, readOnly: entities.readOnly })
        .from(entities)
        .where(
          and(
            eq(entities.id, body.taskId),
            eq(entities.workspaceId, workspaceId),
            eq(entities.kind, "task"),
          ),
        )
        .for("update");
      const task = tasks.at(0);
      if (!task) {
        return Result.err(
          new HandlerError({ status: 404, message: "Task not found" }),
        );
      }
      if (task.readOnly) {
        return Result.err(
          new HandlerError({ status: 409, message: "Task is read-only" }),
        );
      }
      if (!members.has(body.userId)) {
        return Result.err(
          new HandlerError({
            status: 400,
            message: "User is not a member of this workspace",
          }),
        );
      }

      const written = await writeTaskAssignments({
        tx,
        workspaceId,
        assignments: [{ entityId: body.taskId, userId: body.userId, role }],
      });

      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
        resourceId: body.taskId,
        metadata: {
          kind: "task",
          change: "assignee-added",
          assigneeUserId: body.userId,
          role,
        },
      });
      return Result.ok(
        await taskAssignedNotifications(tx, {
          actorUserId,
          workspaceId,
          written,
        }),
      );
    }),
  );

  fileNotifications(notifications);
  return Result.ok({ success: true });
};

const addAssignee = createSafeHandler(
  {
    effect: "write",
    contract: "patch",
    description:
      "Assign one member of the matter to a task, in a role that defaults to " +
      "assignee. Repeating an assignment updates that user's role instead of " +
      "duplicating it. Refused when the user is not a member of this matter " +
      "and when the task is read-only. Remove an assignment with " +
      "tasks.assignees.remove.",
    permissions: { entity: ["update"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    realtime: taskRealtimeUpdates,
    mcp: { type: "covered", by: "save_task" },
    body: addAssigneeBodySchema,
  },
  async function* ({ workspaceId, user, body, safeDb, recordAuditEvent }) {
    return yield* addAssigneeHandler({
      safeDb,
      workspaceId,
      actorUserId: user.id,
      recordAuditEvent,
      body,
    });
  },
);

export default addAssignee;
