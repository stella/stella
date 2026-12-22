import setDefault from "@/api/handlers/number-series/default/update";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withIssuerSeries } from "@/api/tests/helpers/issuer-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  setDefault,
  "selecting an invoice series changes only that issuer and document type once across retries",
  async (verify, databaseUrl) => {
    await withIssuerSeries(
      databaseUrl,
      async ({ context, userId, before, read, target, current, others }) => {
        const input = (role: "owner" | "intern") =>
          createTestHandlerContext<Parameters<typeof setDefault.handler>[0]>({
            ...context("POST", role, {
              numberSeriesId: target.id,
              child: "/default",
            }),
            params: { numberSeriesId: target.id },
          });
        await verify({
          read,
          before,
          refused: input("intern"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: () => input("owner"),
          replay: "same-success",
          success: { id: target.id, isDefault: true },
          after: {
            ...before,
            series: new Set([
              { ...target, isDefault: true },
              { ...current, isDefault: false },
              ...others,
            ]),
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
