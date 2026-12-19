import remove from "@/api/handlers/billing-codes/firm/delete";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { withFirmCodes } from "@/api/tests/helpers/billing-code-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  remove,
  "a firm code removal preserves the matching code in the matter",
  async (verify, databaseUrl) => {
    await withFirmCodes(
      databaseUrl,
      async ({ context, userId, read, firm, matter }) => {
        const input = (id: typeof matter.id) =>
          createTestHandlerContext<Parameters<typeof remove.handler>[0]>({
            ...context("DELETE", "owner"),
            body: { id },
          });
        await verify({
          read,
          before: { codes: new Set([matter, firm]), events: [] },
          refused: input(matter.id),
          refusal: {
            code: 404,
            response: {
              code: "billing_code_not_found",
              message: "Billing code not found",
            },
          },
          retry: input(firm.id),
          success: { deleted: true },
          after: {
            codes: new Set([matter]),
            events: [
              { action: AUDIT_ACTION.DELETE, resourceId: firm.id, userId },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
