import { setSystemTime } from "bun:test";
import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import createExpense from "@/api/handlers/expenses/create";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { cents } from "@/api/lib/money";
import { withExpenseWorkflow } from "@/api/tests/helpers/expense-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  createExpense,
  "correcting a future expense to the local day records one marked-up draft across a replay",
  async (verify, databaseUrl) => {
    await withExpenseWorkflow(
      databaseUrl,
      async ({ context, read, expenseId, neighborId, userId, draft }) => {
        const courier = {
          matterId: draft.matterId,
          amount: cents(12_345),
          currency: "EUR",
          category: "courier",
          description: "Deliver signed originals",
          invoiceDescription: "Courier service",
          markup: 15,
        };
        const input = (dateIncurred: string, timezoneId = "Europe/Prague") => {
          const attempt = context("PUT", "owner");
          attempt.request.headers.set(
            "Idempotency-Key",
            `courier-${dateIncurred}-${timezoneId}`,
          );
          return createTestHandlerContext<
            Parameters<typeof createExpense.handler>[0]
          >({
            ...attempt,
            body: v.parse(createExpense.config.body, {
              ...courier,
              dateIncurred,
              timezoneId,
            }),
          });
        };
        const expenses = { [expenseId]: draft, [neighborId]: draft };
        const today = "2026-03-09";
        setSystemTime(new Date("2026-03-08T23:45:00Z"));
        try {
          await verify({
            read,
            before: { expenses, events: [] },
            refused: input("2026-03-10"),
            refusal: {
              code: 400,
              response: { message: "Date incurred cannot be in the future" },
            },
            retry: () => input(today),
            replay: "stored-response",
            seededIds: Object.keys(expenses),
            created: (id) => ({
              expenses: {
                ...expenses,
                [id]: { ...draft, ...courier, dateIncurred: today },
              },
              events: [{ action: AUDIT_ACTION.CREATE, resourceId: id, userId }],
            }),
          });

          const recorded = await read();
          deepStrictEqual(
            unwrapStatus(
              await createExpense.handler(input(today, "Not/A_Real_Zone")),
            ),
            { code: 400, value: { message: "Invalid timezone identifier" } },
          );
          deepStrictEqual(await read(), recorded);
        } finally {
          setSystemTime();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
