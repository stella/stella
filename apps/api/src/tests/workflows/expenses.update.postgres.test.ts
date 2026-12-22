import updateExpense from "@/api/handlers/expenses/update";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { cents } from "@/api/lib/money";
import { withExpenseWorkflow } from "@/api/tests/helpers/expense-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateExpense,
  "an expense that would round to zero accepts an explicit amount in yen on retry",
  async (verify, databaseUrl) => {
    await withExpenseWorkflow(
      databaseUrl,
      async ({ context, read, expenseId, neighborId, userId, draft }) => {
        const input = (change: { amount?: number }) =>
          createTestHandlerContext<Parameters<typeof updateExpense.handler>[0]>(
            {
              ...context("PATCH", "owner"),
              body: { id: expenseId, currency: "JPY", ...change },
            },
          );
        await verify({
          read,
          before: {
            expenses: { [expenseId]: draft, [neighborId]: draft },
            events: [],
          },
          refused: input({}),
          refusal: {
            code: 400,
            response: {
              message:
                "This expense cannot be restated in the new currency; " +
                "send the amount in that currency instead",
            },
          },
          retry: input({ amount: 25 }),
          success: { id: expenseId },
          after: {
            expenses: {
              [expenseId]: { ...draft, currency: "JPY", amount: cents(25) },
              [neighborId]: draft,
            },
            events: [
              { action: AUDIT_ACTION.UPDATE, resourceId: expenseId, userId },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
