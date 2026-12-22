import deleteBillingCode from "@/api/handlers/billing-codes/delete";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { withBillingCodeWorkflow } from "@/api/tests/helpers/billing-code-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  deleteBillingCode,
  "after an intern is denied, deleting an activity code preserves recorded time and the matching task code",
  async (verify, databaseUrl) => {
    await withBillingCodeWorkflow(
      databaseUrl,
      async ({ context, read, activityId, taskId, userId, before }) => {
        const input = (role: "intern" | "owner") =>
          createTestHandlerContext<
            Parameters<typeof deleteBillingCode.handler>[0]
          >({
            ...context("DELETE", role),
            body: { id: activityId },
          });
        await verify({
          read,
          before,
          refused: input("intern"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: input("owner"),
          success: { deleted: true },
          after: {
            codes: { [taskId]: before.codes[taskId] },
            entries: before.entries,
            events: [
              { action: AUDIT_ACTION.DELETE, resourceId: activityId, userId },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
