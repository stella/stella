import deleteExpense from "@/api/handlers/expenses/delete";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { withExpenseWorkflow } from "@/api/tests/helpers/expense-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  deleteExpense,
  "an intern cannot delete an expense and the owner deletes only the selected draft",
  async (verify, databaseUrl) => {
    await withExpenseWorkflow(
      databaseUrl,
      async ({ context, read, expenseId, neighborId, userId, draft }) => {
        const input = (role: "intern" | "owner") =>
          createTestHandlerContext<Parameters<typeof deleteExpense.handler>[0]>(
            {
              ...context("DELETE", role),
              body: { id: expenseId },
            },
          );
        await verify({
          read,
          before: {
            expenses: { [expenseId]: draft, [neighborId]: draft },
            events: [],
          },
          refused: input("intern"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: input("owner"),
          success: { deleted: true },
          after: {
            expenses: { [neighborId]: draft },
            events: [
              { action: AUDIT_ACTION.DELETE, resourceId: expenseId, userId },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
