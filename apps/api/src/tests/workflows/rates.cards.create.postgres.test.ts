import create from "@/api/handlers/rates/cards/create";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withRateWorkflow } from "@/api/tests/helpers/rate-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  create,
  "replacing the firm default preserves the other owner's default and retires the previous prices",
  async (verify, databaseUrl) => {
    await withRateWorkflow(
      databaseUrl,
      async ({ context, seedTableCreation }) => {
        const input = (role: "intern" | "owner") =>
          createTestHandlerContext<Parameters<typeof create.handler>[0]>({
            ...context("PUT", role),
            body: {
              owner: { scope: "organization" },
              name: "New default",
              currency: "USD",
              isDefault: true,
            },
          });
        const creation = await seedTableCreation();
        await verify({
          ...creation,
          refused: input("intern"),
          retry: () => input("owner"),
          replay: "stored-response",
        });
      },
      "rate-cards",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
