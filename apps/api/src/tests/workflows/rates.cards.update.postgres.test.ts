import update from "@/api/handlers/rates/cards/update";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withRateWorkflow } from "@/api/tests/helpers/rate-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  update,
  "switching the default firm table converts both rates once and prices work in the new currency",
  async (verify, databaseUrl) => {
    await withRateWorkflow(
      databaseUrl,
      async ({ context, primary, secondary, tableEdit }) => {
        const input = (isDefault: boolean) =>
          createTestHandlerContext<Parameters<typeof update.handler>[0]>({
            ...context("PATCH", "owner"),
            body: {
              id: isDefault ? secondary.id : primary.id,
              currency: "JPY",
              isDefault,
            },
          });
        await verify({
          ...tableEdit,
          refused: input(false),
          retry: () => input(true),
          replay: "same-success",
        });
      },
      "rate-cards",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
