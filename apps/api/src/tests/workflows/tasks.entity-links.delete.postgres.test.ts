import deleteEntityLink from "@/api/handlers/tasks/entity-links/delete";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withTaskWorkflow } from "@/api/tests/helpers/task-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  deleteEntityLink,
  "a read-only task keeps its link while removing another link preserves both endpoints",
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
        const input = (linkId: SafeId<"entityLink">) =>
          createTestHandlerContext<
            Parameters<typeof deleteEntityLink.handler>[0]
          >({
            ...context(
              new Request(
                `https://example.test/v1/tasks/${workspaceId}/links`,
                {
                  method: "DELETE",
                },
              ),
              "/v1/tasks/:workspaceId/links",
            ),
            body: { linkId },
          });
        await verify({
          read,
          before,
          refused: input(locked.link.id),
          refusal: { code: 409, response: { message: "Task is read-only" } },
          retry: input(writable.link.id),
          success: { success: true },
          after: {
            ...before,
            links: new Set([locked.link]),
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
