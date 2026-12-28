import { deepStrictEqual } from "node:assert";

import { BILLING_STATUS } from "@/api/db/schema";
import updateExpense from "@/api/handlers/expenses/update";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { cents } from "@/api/lib/money";
import { withExpenseWorkflow } from "@/api/tests/helpers/expense-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  refusesStaleWrite,
  storesOneOfTwo,
} from "@/api/tests/helpers/stale-write";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateExpense,
  "an expense takes an explicit amount in yen on retry, and only an approver or the matter lead approves it, returns it or changes it once approved",
  async (verify, databaseUrl) => {
    await withExpenseWorkflow(
      databaseUrl,
      async ({
        context,
        read,
        expenseId,
        neighborId,
        userId,
        memberId,
        draft,
        makeMemberLead,
        versionOf,
      }) => {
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

        type Change = {
          amount?: number;
          billable?: boolean;
          currency?: string;
          description?: string;
          markup?: number;
          status?: "approved" | "draft";
        };
        const update = async (
          role: "intern" | "member" | "owner",
          change: Change,
        ) =>
          unwrapStatus(
            await updateExpense.handler(
              createTestHandlerContext<
                Parameters<typeof updateExpense.handler>[0]
              >({
                ...context("PATCH", role),
                body: { id: expenseId, ...change },
              }),
            ),
          );
        const stored = async () => {
          const { expenses, events } = await read();
          return {
            expense: expenses[expenseId],
            neighbor: expenses[neighborId],
            actors: events.map((event) => event.userId).toSorted(),
          };
        };
        const refuses = async (role: "intern" | "member", change: Change) => {
          const before = await stored();
          const label = `${role} ${JSON.stringify(change)}`;
          deepStrictEqual(
            await update(role, change),
            {
              code: 403,
              value: {
                code: "permission_denied",
                message:
                  "This change needs approval rights. Ask someone who can approve time and expenses.",
                hint: "Ask someone who can approve time and expenses to make this change.",
              },
            },
            label,
          );
          deepStrictEqual(await stored(), before, label);
        };
        const accepts = async (
          role: "intern" | "member" | "owner",
          change: Change,
          { audited }: { audited: string | null },
        ) => {
          const before = await stored();
          const label = `${role} ${JSON.stringify(change)}`;
          deepStrictEqual(
            await update(role, change),
            { code: undefined, value: { id: expenseId } },
            label,
          );
          deepStrictEqual(
            await stored(),
            {
              expense: { ...before.expense, ...change },
              neighbor: draft,
              actors: [
                ...before.actors,
                ...(audited === null ? [] : [audited]),
              ].toSorted(),
            },
            label,
          );
        };
        const approved = { status: BILLING_STATUS.APPROVED };
        const returned = { status: BILLING_STATUS.DRAFT };
        const approvedEdits: Change[] = [
          { amount: 2500 },
          { currency: "USD", amount: 25 },
          { markup: 50 },
          { billable: false },
          { description: "Another fee" },
          { amount: 2500, ...approved },
          { amount: 2500, ...returned },
        ];

        // Recording and editing a draft stays open to every role that could.
        await accepts("member", { markup: 10 }, { audited: memberId });
        for (const role of ["intern", "member"] as const) {
          await refuses(role, approved);
          await refuses(role, { amount: 2500, ...approved });
        }

        await accepts("owner", approved, { audited: userId });
        await accepts("owner", approved, { audited: null });
        for (const role of ["intern", "member"] as const) {
          await refuses(role, approved);
          await refuses(role, returned);
          for (const change of approvedEdits) {
            await refuses(role, change);
          }
        }

        // An approver's own change keeps the approval, as it does for time.
        await accepts("owner", { amount: 30 }, { audited: userId });
        await accepts("owner", returned, { audited: userId });
        await accepts("owner", returned, { audited: null });
        await accepts("member", { amount: 35 }, { audited: memberId });

        // The lead reviews the matter's expenses, but edits only its drafts.
        await makeMemberLead();
        await refuses("intern", approved);
        await accepts("member", approved, { audited: memberId });
        await accepts("member", approved, { audited: null });
        await refuses("member", { amount: 2500 });
        await refuses("member", { amount: 2500, ...approved });
        await refuses("member", { amount: 2500, ...returned });
        await accepts("member", returned, { audited: memberId });

        // The approver decides on what they saw: an amount changed meanwhile
        // is shown first, and the decision is asked for again.
        const seenBy =
          (expectedUpdatedAt: string | null) =>
          async (role: "member" | "owner", change: Change) =>
            await updateExpense.handler(
              createTestHandlerContext<
                Parameters<typeof updateExpense.handler>[0]
              >({
                ...context("PATCH", role),
                body: { id: expenseId, expectedUpdatedAt, ...change },
              }),
            );
        const first = seenBy(await versionOf(expenseId));
        await accepts("member", { amount: 4000 }, { audited: memberId });
        await refusesStaleWrite({
          read: stored,
          write: async () => await first("owner", approved),
        });
        await refusesStaleWrite({
          read: stored,
          write: async () => await first("owner", { description: "Copies" }),
        });
        const second = seenBy(await versionOf(expenseId));
        await storesOneOfTwo([
          second("owner", { markup: 5 }),
          second("member", { amount: 4100 }),
        ]);
        deepStrictEqual(
          unwrapStatus(
            await seenBy(await versionOf(expenseId))("owner", approved),
          ),
          { code: undefined, value: { id: expenseId } },
        );

        // Naming only the expense writes nothing and records nothing, and is
        // refused like any other edit once the expense changed.
        await refusesStaleWrite({
          read: stored,
          write: async () => await first("owner", {}),
        });
        const version = await versionOf(expenseId);
        await accepts("owner", {}, { audited: null });
        deepStrictEqual(await versionOf(expenseId), version);

        // The same value under a currency with three decimals: 7 yen is 7.000
        // dinars. Past the largest amount an answer can carry, the person has
        // to state it.
        await accepts("owner", { amount: 7 }, { audited: userId });
        deepStrictEqual(await update("owner", { currency: "KWD" }), {
          code: undefined,
          value: { id: expenseId },
        });
        const restated = await stored();
        deepStrictEqual(
          [restated.expense?.currency, restated.expense?.amount],
          ["KWD", cents(7000)],
        );
        const largest = { amount: Number.MAX_SAFE_INTEGER, currency: "JPY" };
        await accepts("owner", largest, { audited: userId });
        const unchanged = await stored();
        deepStrictEqual((await update("owner", { currency: "KWD" })).code, 400);
        deepStrictEqual(await stored(), unchanged);
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
