import remove from "@/api/handlers/rates/entries/delete";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withRateWorkflow } from "@/api/tests/helpers/rate-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  remove,
  "a rate entry belongs to its matter rate table and deleting it preserves fallback rates",
  async (verify, databaseUrl) => {
    await withRateWorkflow(
      databaseUrl,
      async ({
        context,
        read,
        before,
        primary,
        secondary,
        userId,
        fallback,
        line,
        sibling,
        workspaceId,
      }) => {
        const input = (id: typeof primary.id) =>
          createTestHandlerContext<Parameters<typeof remove.handler>[0]>({
            ...context("DELETE", "owner", { rateTableId: id }),
            params: { rateTableId: id, workspaceId },
            body: { id: line.id },
          });
        await verify({
          read,
          before,
          refused: input(primary.id),
          refusal: {
            code: 404,
            response: {
              code: "rate_entry_not_found",
              message: "Rate entry not found",
            },
          },
          retry: input(secondary.id),
          success: { deleted: true },
          after: {
            tables: before.tables,
            lines: new Set([fallback, sibling]),
            events: [
              { action: AUDIT_ACTION.DELETE, resourceId: line.id, userId },
            ],
          },
        });
      },
      "rates",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
