import update from "@/api/handlers/rates/cards/entries/update";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withRateWorkflow } from "@/api/tests/helpers/rate-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  update,
  "editing a firm rate line rejects stale currency and prices work once across retries",
  async (verify, databaseUrl) => {
    await withRateWorkflow(
      databaseUrl,
      async ({ context, primary, fallback, entryEdit }) => {
        const input = (currency: string) =>
          createTestHandlerContext<Parameters<typeof update.handler>[0]>({
            ...context("PATCH", "owner", { rateTableId: primary.id }),
            params: { rateTableId: primary.id },
            body: { id: fallback.id, currency, hourlyRate: 17_500 },
          });
        await verify({
          ...entryEdit,
          refused: input("USD"),
          retry: () => input("EUR"),
          replay: "same-success",
        });
      },
      "rate-cards",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
