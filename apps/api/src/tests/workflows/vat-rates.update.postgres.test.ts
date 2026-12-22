import updateRate from "@/api/handlers/vat-rates/update";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withRatePeriods } from "@/api/tests/helpers/vat-rate-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateRate,
  "VAT rate periods may meet at the next effective date without overlapping or changing the next rate",
  async (verify, databaseUrl) => {
    await withRatePeriods(
      databaseUrl,
      async ({ context, userId, target, next, read }) => {
        const rateBps = 2000;
        const input = (validTo: string) =>
          createTestHandlerContext<Parameters<typeof updateRate.handler>[0]>({
            ...context("PATCH", "owner", { vatRateId: target.id }),
            params: { vatRateId: target.id },
            body: { rateBps, validTo },
          });
        await verify({
          read,
          before: { rates: new Set([target, next]), events: [] },
          refused: input("2026-01-02"),
          refusal: {
            code: 409,
            response: {
              message: "VAT rate validity overlaps an existing period",
            },
          },
          retry: input(next.validFrom),
          success: { id: target.id },
          after: {
            rates: new Set([
              { ...target, rateBps, validTo: next.validFrom },
              next,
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
