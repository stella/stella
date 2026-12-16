import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import type { SafeDb } from "@/api/db/safe-db-types";
import { entities } from "@/api/db/schema";
import { taskRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditEvent, AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema, userIdSchema } from "@/api/lib/custom-schema";
import { TASK_ASSIGNEE_ROLE } from "@/api/lib/entity-constants";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { NewNotification } from "@/api/lib/notifications/notifications";
import {
  lockTaskAssignmentMembers,
  removeTaskAssignment,
  writeTaskAssignments,
} from "@/api/lib/tasks/assignment-membership";
import {
  fileTaskAssignedNotifications,
  taskAssignedNotifications,
} from "@/api/lib/tasks/assignment-notifications";
import type { FileTaskAssignedNotifications } from "@/api/lib/tasks/assignment-notifications";

const moveAssigneeBodySchema = v.object({
  taskId: resourceIdSchema("entity"),
  fromUserId: v.nullable(userIdSchema),
  toUserId: v.nullable(userIdSchema),
});

export type MoveAssigneeHandlerProps = {
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
  /** The authenticated caller, who is never notified of their own action. */
  actorUserId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
  body: v.InferOutput<typeof moveAssigneeBodySchema>;
  fileNotifications?: FileTaskAssignedNotifications;
};

type MoveAssigneeTxResult =
  | { ok: true; notifications: NewNotification[] }
  | { ok: false; status: 400 | 404 | 409; message: string };

// Lock workspace -> membership -> task for both halves of a move. A failed
// destination validation preserves the previous assignments and their audit.
export const moveAssigneeHandler = async function* ({
  safeDb,
  workspaceId,
  actorUserId,
  recordAuditEvent,
  body,
  fileNotifications = fileTaskAssignedNotifications,
}: MoveAssigneeHandlerProps) {
  const { taskId, fromUserId, toUserId } = body;

  if (fromUserId === null && toUserId === null) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "At least one of fromUserId or toUserId is required",
      }),
    );
  }

  const txResult = yield* Result.await(
    safeDb(async (tx): Promise<MoveAssigneeTxResult> => {
      const members = await lockTaskAssignmentMembers({
        tx,
        workspaceId,
        userIds: toUserId === null ? [] : [toUserId],
      });
      const taskRows = await tx
        .select({ id: entities.id, readOnly: entities.readOnly })
        .from(entities)
        .where(
          and(
            eq(entities.id, taskId),
            eq(entities.kind, "task"),
            eq(entities.workspaceId, workspaceId),
          ),
        )
        .for("update");
      const task = taskRows.at(0);

      if (!task) {
        return { ok: false, status: 404, message: "Task not found" };
      }
      if (task.readOnly) {
        return { ok: false, status: 409, message: "Task is read-only" };
      }

      if (toUserId !== null && !members.has(toUserId)) {
        return {
          ok: false,
          status: 400,
          message: "User is not a member of this workspace",
        };
      }

      if (fromUserId !== null) {
        await removeTaskAssignment({
          tx,
          workspaceId,
          entityId: taskId,
          userId: fromUserId,
        });
      }

      const written =
        toUserId === null
          ? []
          : await writeTaskAssignments({
              tx,
              workspaceId,
              assignments: [
                {
                  entityId: taskId,
                  userId: toUserId,
                  role: TASK_ASSIGNEE_ROLE.ASSIGNEE,
                },
              ],
            });

      const events: AuditEvent[] = [];
      if (fromUserId !== null) {
        events.push({
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
          resourceId: taskId,
          metadata: {
            kind: "task",
            change: "assignee-removed",
            assigneeUserId: fromUserId,
          },
        });
      }
      if (toUserId !== null) {
        events.push({
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
          resourceId: taskId,
          metadata: {
            kind: "task",
            change: "assignee-added",
            assigneeUserId: toUserId,
            role: TASK_ASSIGNEE_ROLE.ASSIGNEE,
          },
        });
      }
      await recordAuditEvent(tx, events);

      return {
        ok: true,
        notifications: await taskAssignedNotifications(tx, {
          actorUserId,
          workspaceId,
          written,
        }),
      };
    }),
  );

  if (!txResult.ok) {
    return Result.err(
      new HandlerError({ status: txResult.status, message: txResult.message }),
    );
  }

  fileNotifications(txResult.notifications);
  return Result.ok({ success: true });
};

const moveAssignee = createSafeHandler(
  {
    effect: "write",
    contract: "patch",
    description:
      "Reassign a task from one member to another in one atomic step: " +
      "removes fromUserId (when not null) and adds toUserId (when not null) " +
      "together, so a failed add can never leave the task with neither " +
      "assignee. At least one of the two must be non-null. Refused when a " +
      "new toUserId is not a member of this matter and when the task is " +
      "read-only.",
    permissions: { entity: ["update"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    realtime: taskRealtimeUpdates,
    mcp: { type: "covered", by: "save_task" },
    body: moveAssigneeBodySchema,
  },
  async function* ({ workspaceId, user, body, safeDb, recordAuditEvent }) {
    return yield* moveAssigneeHandler({
      safeDb,
      workspaceId,
      actorUserId: user.id,
      recordAuditEvent,
      body,
    });
  },
);

export default moveAssignee;
