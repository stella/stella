import updateSeries from "@/api/handlers/number-series/update";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withIssuerSeries } from "@/api/tests/helpers/issuer-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateSeries,
  "an allocated series can be renamed without changing its number format, counters or issuer defaults",
  async (verify, databaseUrl) => {
    await withIssuerSeries(
      databaseUrl,
      async ({ context, userId, before, read, target, current, others }) => {
        const name = "Domestic invoices";
        const input = (padding: number) =>
          createTestHandlerContext<Parameters<typeof updateSeries.handler>[0]>({
            ...context("PATCH", "owner", { numberSeriesId: target.id }),
            params: { numberSeriesId: target.id },
            body: { name, padding },
          });
        await verify({
          read,
          before,
          refused: input(target.padding + 1),
          refusal: {
            code: 409,
            response: {
              message: "Pattern and padding cannot change after allocation",
            },
          },
          retry: input(target.padding),
          success: { id: target.id },
          after: {
            ...before,
            series: new Set([{ ...target, name }, current, ...others]),
            events: [
              { action: AUDIT_ACTION.UPDATE, resourceId: target.id, userId },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
