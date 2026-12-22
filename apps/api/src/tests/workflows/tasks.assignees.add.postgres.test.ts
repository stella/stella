import addAssignee from "@/api/handlers/tasks/assignees/add";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { TASK_ASSIGNEE_ROLE } from "@/api/lib/entity-constants";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withTaskWorkflow } from "@/api/tests/helpers/task-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  addAssignee,
  "changing an existing assignee to reviewer keeps the assignment identity and sibling role",
  async (verify, databaseUrl) => {
    await withTaskWorkflow(
      databaseUrl,
      async ({
        context,
        workspaceId,
        userId,
        writable,
        locked,
        read,
        before,
      }) => {
        const input = (taskId: SafeId<"entity">) =>
          createTestHandlerContext<Parameters<typeof addAssignee.handler>[0]>({
            ...context(
              new Request(
                `https://example.test/v1/tasks/${workspaceId}/assignees`,
                {
                  method: "POST",
                },
              ),
              "/v1/tasks/:workspaceId/assignees",
            ),
            body: { taskId, userId, role: TASK_ASSIGNEE_ROLE.REVIEWER },
          });
        await verify({
          read,
          before,
          refused: input(locked.task.id),
          refusal: { code: 409, response: { message: "Task is read-only" } },
          retry: input(writable.task.id),
          success: { success: true },
          after: {
            ...before,
            assignees: new Set([
              locked.assignee,
              { ...writable.assignee, role: TASK_ASSIGNEE_ROLE.REVIEWER },
            ]),
            events: [
              {
                action: AUDIT_ACTION.UPDATE,
                resourceId: writable.task.id,
                userId,
              },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
