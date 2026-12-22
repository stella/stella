import create from "@/api/handlers/rates/entries/create";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withRateWorkflow } from "@/api/tests/helpers/rate-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  create,
  "a matter rate rejects an overlapping default and prices a person only within the inclusive date range",
  async (verify, databaseUrl) => {
    await withRateWorkflow(
      databaseUrl,
      async ({ context, primary, userId, entryCreate, workspaceId }) => {
        const input = (person: typeof userId | null) =>
          createTestHandlerContext<Parameters<typeof create.handler>[0]>({
            ...context("PUT", "owner", { rateTableId: primary.id }),
            params: { rateTableId: primary.id, workspaceId },
            body: {
              userId: person,
              currency: "EUR",
              hourlyRate: 21_000,
              effectiveFrom: "2026-02-01",
              effectiveTo: "2026-02-28",
            },
          });
        await verify({
          ...entryCreate,
          refused: input(null),
          retry: () => input(userId),
          replay: "stored-response",
        });
      },
      "rates",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
