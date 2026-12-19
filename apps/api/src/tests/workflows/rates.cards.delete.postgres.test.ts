import remove from "@/api/handlers/rates/cards/delete";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withRateRemovalWorkflow } from "@/api/tests/helpers/rate-removal-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  remove,
  "the default rate card survives while another table exists and only the deleted table loses its lines",
  async (verify, databaseUrl) => {
    await withRateRemovalWorkflow(
      databaseUrl,
      async ({
        context,
        read,
        before,
        primary,
        secondary,
        userId,
        fallback,
      }) => {
        const input = (id: typeof primary.id) =>
          createTestHandlerContext<Parameters<typeof remove.handler>[0]>({
            ...context("DELETE", "owner"),
            body: { id },
          });
        await verify({
          read,
          before,
          refused: input(primary.id),
          refusal: {
            code: 400,
            response: {
              code: "rate_table_default_in_use",
              message:
                "Cannot delete the default rate table while its owner has other tables. Set another table as default first.",
            },
          },
          retry: input(secondary.id),
          success: { deleted: true },
          after: {
            tables: new Set([primary]),
            lines: new Set([fallback]),
            events: [
              { action: AUDIT_ACTION.DELETE, resourceId: secondary.id, userId },
            ],
          },
        });
      },
      "rate-cards",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
