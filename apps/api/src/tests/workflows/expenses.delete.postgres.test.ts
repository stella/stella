import { deepStrictEqual } from "node:assert";

import { BILLING_STATUS } from "@/api/db/schema";
import deleteExpense from "@/api/handlers/expenses/delete";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { withExpenseWorkflow } from "@/api/tests/helpers/expense-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  deleteExpense,
  "an intern cannot delete an expense and the owner deletes only the selected draft; an approved one is written off only by an approver",
  async (verify, databaseUrl) => {
    await withExpenseWorkflow(
      databaseUrl,
      async ({
        context,
        read,
        expenseId,
        neighborId,
        userId,
        draft,
        approve,
      }) => {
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

        await approve(neighborId);
        const writeOff = async (role: "member" | "owner") =>
          unwrapStatus(
            await deleteExpense.handler(
              createTestHandlerContext<
                Parameters<typeof deleteExpense.handler>[0]
              >({ ...context("DELETE", role), body: { id: neighborId } }),
            ),
          );
        const approved = await read();
        deepStrictEqual(await writeOff("member"), {
          code: 403,
          value: {
            code: "permission_denied",
            message:
              "This change needs approval rights. Ask someone who can approve time and expenses.",
            hint: "Ask someone who can approve time and expenses to make this change.",
          },
        });
        deepStrictEqual(await read(), approved);
        deepStrictEqual(await writeOff("owner"), {
          code: undefined,
          value: { deleted: false },
        });
        deepStrictEqual((await read()).expenses, {
          [neighborId]: { ...draft, status: BILLING_STATUS.WRITTEN_OFF },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
