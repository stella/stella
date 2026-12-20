import { and, eq } from "drizzle-orm";

import { BILLING_STATUS, entities, expenses } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import {
  type BillingWorkflow,
  withBillingWorkflow,
} from "@/api/tests/helpers/billing-workflow";

const seedExpenses = async ({
  db,
  organizationId,
  workspaceId,
  userId,
  scopedRead,
  readEvents,
  context,
}: BillingWorkflow) => {
  const matterId = createSafeId<"entity">();
  const expenseId = createSafeId<"expense">();
  const neighborId = createSafeId<"expense">();
  const draft = {
    matterId,
    userId,
    amount: cents(1),
    currency: "USD",
    status: BILLING_STATUS.DRAFT,
    description: "Copying fee",
    invoiceDescription: null,
    category: "filing_fee" as const,
    dateIncurred: "2026-01-02",
    billable: true,
    markup: 0,
  };
  await db.insert(entities).values({
    id: matterId,
    workspaceId,
    kind: "document",
    name: "Lease",
  });
  await db.insert(expenses).values(
    [expenseId, neighborId].map((id) => ({
      ...draft,
      id,
      workspaceId,
      organizationId,
    })),
  );
  const read = async () =>
    await scopedRead(async (tx) => {
      const rows = await tx
        .select({
          id: expenses.id,
          matterId: expenses.matterId,
          userId: expenses.userId,
          amount: expenses.amount,
          currency: expenses.currency,
          status: expenses.status,
          description: expenses.description,
          invoiceDescription: expenses.invoiceDescription,
          category: expenses.category,
          dateIncurred: expenses.dateIncurred,
          billable: expenses.billable,
          markup: expenses.markup,
        })
        .from(expenses)
        .where(
          and(
            eq(expenses.organizationId, organizationId),
            eq(expenses.workspaceId, workspaceId),
          ),
        );
      return {
        expenses: Object.fromEntries(
          rows.map(({ id, ...expense }) => [id, expense]),
        ),
        events: await readEvents(tx),
      };
    });
  return { context, read, expenseId, neighborId, userId, draft };
};

export const withExpenseWorkflow = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof seedExpenses>>) => Promise<void>,
) =>
  await withBillingWorkflow(databaseUrl, "expenses", async (fixture) => {
    await run(await seedExpenses(fixture));
  });
