import { and, eq } from "drizzle-orm";

import {
  auditLogs,
  BILLING_STATUS,
  entities,
  expenses,
  workspaces,
} from "@/api/db/schema";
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
  memberId,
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
  /** What the history says changed on an expense, which may be gone by now. */
  const recordedChanges = async (id: typeof expenseId) =>
    await scopedRead(
      async (tx) =>
        await tx
          .select({ changes: auditLogs.changes })
          .from(auditLogs)
          .where(eq(auditLogs.resourceId, id)),
    );
  /** `updatedAt` as the list gives it to whoever reads the expense now. */
  const versionOf = async (id: typeof expenseId) => {
    const [row] = await db
      .select({ updatedAt: expenses.updatedAt })
      .from(expenses)
      .where(eq(expenses.id, id));
    return row?.updatedAt?.toISOString() ?? null;
  };
  const makeMemberLead = async () => {
    await db
      .update(workspaces)
      .set({ leadUserId: memberId })
      .where(eq(workspaces.id, workspaceId));
  };
  const approve = async (id: typeof expenseId) => {
    await db
      .update(expenses)
      .set({ status: BILLING_STATUS.APPROVED })
      .where(eq(expenses.id, id));
  };
  const recordAsMember = async () => {
    const id = createSafeId<"expense">();
    await db
      .insert(expenses)
      .values({ ...draft, id, userId: memberId, workspaceId, organizationId });
    return id;
  };
  return {
    context,
    read,
    recordAsMember,
    expenseId,
    neighborId,
    userId,
    memberId,
    draft,
    makeMemberLead,
    approve,
    recordedChanges,
    versionOf,
  };
};

export const withExpenseWorkflow = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof seedExpenses>>) => Promise<void>,
) =>
  await withBillingWorkflow(databaseUrl, "expenses", async (fixture) => {
    await run(await seedExpenses(fixture));
  });
