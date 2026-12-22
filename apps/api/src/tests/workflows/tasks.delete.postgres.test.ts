import deleteTask from "@/api/handlers/tasks/delete";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withTaskWorkflow } from "@/api/tests/helpers/task-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  deleteTask,
  "the task route refuses a visible document and removes only the selected task, link and assignee",
  async (verify, databaseUrl) => {
    await withTaskWorkflow(
      databaseUrl,
      async ({
        context,
        workspaceId,
        userId,
        documentId,
        writable,
        read,
        before,
        retained,
      }) => {
        const input = (taskId: SafeId<"entity">) =>
          createTestHandlerContext<Parameters<typeof deleteTask.handler>[0]>({
            ...context(
              new Request(
                `https://example.test/v1/tasks/${workspaceId}/${taskId}`,
                {
                  method: "DELETE",
                },
              ),
              "/v1/tasks/:workspaceId/:taskId",
            ),
            params: { workspaceId, taskId },
          });
        await verify({
          read,
          before,
          refused: input(documentId),
          refusal: {
            code: 404,
            response: { code: "not_found", message: "Task not found" },
          },
          retry: input(writable.task.id),
          success: {},
          after: {
            ...retained,
            events: [
              {
                action: AUDIT_ACTION.DELETE,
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
