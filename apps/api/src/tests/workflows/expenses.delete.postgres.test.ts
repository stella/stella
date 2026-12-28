import { deepStrictEqual } from "node:assert";

import { BILLING_STATUS } from "@/api/db/schema";
import deleteExpense from "@/api/handlers/expenses/delete";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { withExpenseWorkflow } from "@/api/tests/helpers/expense-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { refusesStaleWrite } from "@/api/tests/helpers/stale-write";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  deleteExpense,
  "an intern cannot delete an expense and the owner deletes only the selected draft; a draft goes with its recorder or an approver, and an approved one is written off once, by an approver",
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
        memberId,
        makeMemberLead,
        recordAsMember,
        recordedChanges,
        versionOf,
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

        // The row is gone, so its history is what still says how much it was.
        const { amount, currency, category, matterId, dateIncurred } = draft;
        deepStrictEqual(await recordedChanges(expenseId), [
          {
            changes: {
              deleted: {
                old: { amount, currency, category, matterId, dateIncurred },
                new: null,
              },
            },
          },
        ]);

        const remove = async (
          role: "member" | "owner",
          id: typeof expenseId = neighborId,
        ) =>
          unwrapStatus(
            await deleteExpense.handler(
              createTestHandlerContext<
                Parameters<typeof deleteExpense.handler>[0]
              >({ ...context("DELETE", role), body: { id } }),
            ),
          );
        const refusesMember = async () => {
          const before = await read();
          deepStrictEqual(await remove("member"), {
            code: 403,
            value: {
              code: "permission_denied",
              message:
                "This change needs approval rights. Ask someone who can approve time and expenses.",
              hint: "Ask someone who can approve time and expenses to make this change.",
            },
          });
          deepStrictEqual(await read(), before);
        };

        // Leading the matter adds nothing to deleting, as for time entries.
        await refusesMember();
        await makeMemberLead();
        await refusesMember();
        const own = await recordAsMember();
        deepStrictEqual((await read()).expenses[own], {
          ...draft,
          userId: memberId,
        });
        deepStrictEqual(await remove("member", own), {
          code: undefined,
          value: { deleted: true },
        });
        deepStrictEqual((await read()).expenses, { [neighborId]: draft });

        // Deleting a draft never writes off one approved meanwhile, and a
        // draft that changed is shown first.
        const removeSeen = async (expectedUpdatedAt: string | null) =>
          await deleteExpense.handler(
            createTestHandlerContext<
              Parameters<typeof deleteExpense.handler>[0]
            >({
              ...context("DELETE", "owner"),
              body: {
                id: neighborId,
                expectedUpdatedAt,
                expectedStatus: BILLING_STATUS.DRAFT,
              },
            }),
          );
        await refusesStaleWrite({
          read,
          write: async () => await removeSeen("2026-01-01T00:00:00.000Z"),
        });

        await approve(neighborId);
        await refusesStaleWrite({
          read,
          write: async () => await removeSeen(await versionOf(neighborId)),
        });
        await refusesMember();
        const writtenOff = { code: undefined, value: { deleted: false } };
        deepStrictEqual(await remove("owner"), writtenOff);
        deepStrictEqual(await recordedChanges(neighborId), [
          {
            changes: {
              status: {
                old: BILLING_STATUS.APPROVED,
                new: BILLING_STATUS.WRITTEN_OFF,
              },
            },
          },
        ]);
        const after = await read();
        deepStrictEqual(after.expenses, {
          [neighborId]: { ...draft, status: BILLING_STATUS.WRITTEN_OFF },
        });
        deepStrictEqual(await remove("owner"), writtenOff);
        deepStrictEqual(await read(), after);
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
