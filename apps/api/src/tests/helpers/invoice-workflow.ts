import { and, eq } from "drizzle-orm";

import { INVOICE_LINE_SOURCE } from "@stll/api-contract";

import {
  BILLING_STATUS,
  entities,
  expenses,
  INVOICE_STATUS,
  invoiceLines,
  invoices,
  timeEntries,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import {
  type BillingWorkflow,
  withBillingWorkflow,
} from "@/api/tests/helpers/billing-workflow";
import { storedInvoiceVersion } from "@/api/tests/helpers/invoice-tool-fixtures";
import { ISSUABLE_BUYER_PARTICULARS } from "@/api/tests/helpers/issuing-seller";

const seedDraft = async ({
  db,
  organizationId,
  workspaceId,
  userId,
  scopedRead: asOwner,
}: BillingWorkflow) => {
  const scope = { organizationId, workspaceId };
  const seededAt = new Date("2026-01-03T09:00:00Z");
  const invoice = {
    id: createSafeId<"invoice">(),
    status: INVOICE_STATUS.DRAFT,
    currency: "USD",
    netAmount: cents(13_500),
    vatAmount: cents(0),
    totalAmount: cents(13_500),
  };
  await db.insert(invoices).values({
    ...scope,
    ...invoice,
    updatedAt: storedInvoiceVersion(seededAt.toISOString()),
    ...ISSUABLE_BUYER_PARTICULARS,
    invoiceDate: "2026-01-03",
  });
  const billed = {
    invoiceId: invoice.id,
    status: BILLING_STATUS.BILLED,
    currency: invoice.currency,
  };
  const time = {
    ...billed,
    id: createSafeId<"timeEntry">(),
    billedMinutes: 60,
    rateAtEntry: cents(12_000),
  };
  const expense = {
    ...billed,
    id: createSafeId<"expense">(),
    amount: cents(1500),
  };
  const matterId = createSafeId<"entity">();
  await db.insert(entities).values({
    id: matterId,
    workspaceId,
    kind: "document",
    name: "Lease",
  });
  await db.insert(timeEntries).values({
    ...scope,
    ...time,
    userId,
    dateWorked: "2026-01-02",
    timezoneId: "UTC",
    narrative: "Review lease",
    durationMinutes: 60,
  });
  await db.insert(expenses).values({
    ...scope,
    ...expense,
    userId,
    matterId,
    category: "filing_fee",
    description: "Filing",
    dateIncurred: "2026-01-02",
  });
  const lines = [
    {
      id: createSafeId<"invoiceLine">(),
      invoiceId: invoice.id,
      source: INVOICE_LINE_SOURCE.TIME_ENTRY,
      timeEntryId: time.id,
      expenseId: null,
      grossAmount: time.rateAtEntry,
    },
    {
      id: createSafeId<"invoiceLine">(),
      invoiceId: invoice.id,
      source: INVOICE_LINE_SOURCE.EXPENSE,
      timeEntryId: null,
      expenseId: expense.id,
      grossAmount: expense.amount,
    },
  ];
  // Invoice lines enforce RLS even on the table owner.
  await asOwner(async (tx) => {
    await tx.insert(invoiceLines).values(
      lines.map((line, position) => ({
        ...scope,
        ...line,
        vatRateBps: 0,
        vatTreatment: "domestic_vat" as const,
        position,
        updatedAt: seededAt,
        description: line.timeEntryId ? "Review lease" : "Filing",
        quantity: "1",
        unitPrice: line.grossAmount,
        netAmount: line.grossAmount,
        vatAmount: cents(0),
      })),
    );
  });
  return { invoice, time, expense, lines, seededAt };
};

const readInvoices = async ({
  organizationId,
  workspaceId,
  scopedRead,
  readEvents,
}: BillingWorkflow) =>
  await scopedRead(async (tx) => {
    const drafts = await tx
      .select({
        id: invoices.id,
        status: invoices.status,
        currency: invoices.currency,
        netAmount: invoices.netAmount,
        vatAmount: invoices.vatAmount,
        totalAmount: invoices.totalAmount,
      })
      .from(invoices)
      .where(
        and(
          eq(invoices.organizationId, organizationId),
          eq(invoices.workspaceId, workspaceId),
        ),
      );
    const lines = await tx
      .select({
        id: invoiceLines.id,
        invoiceId: invoiceLines.invoiceId,
        source: invoiceLines.source,
        timeEntryId: invoiceLines.timeEntryId,
        expenseId: invoiceLines.expenseId,
        grossAmount: invoiceLines.grossAmount,
      })
      .from(invoiceLines)
      .where(
        and(
          eq(invoiceLines.organizationId, organizationId),
          eq(invoiceLines.workspaceId, workspaceId),
        ),
      );
    const time = await tx
      .select({
        id: timeEntries.id,
        status: timeEntries.status,
        invoiceId: timeEntries.invoiceId,
        currency: timeEntries.currency,
        billedMinutes: timeEntries.billedMinutes,
        rateAtEntry: timeEntries.rateAtEntry,
      })
      .from(timeEntries)
      .where(
        and(
          eq(timeEntries.organizationId, organizationId),
          eq(timeEntries.workspaceId, workspaceId),
        ),
      );
    const costs = await tx
      .select({
        id: expenses.id,
        status: expenses.status,
        invoiceId: expenses.invoiceId,
        currency: expenses.currency,
        amount: expenses.amount,
      })
      .from(expenses)
      .where(
        and(
          eq(expenses.organizationId, organizationId),
          eq(expenses.workspaceId, workspaceId),
        ),
      );
    return {
      invoices: new Set(drafts),
      lines: new Set(lines),
      time: new Set(time),
      expenses: new Set(costs),
      events: new Set(await readEvents(tx)),
    };
  });

type Draft = Awaited<ReturnType<typeof seedDraft>>;
type InvoiceFixture = Pick<
  BillingWorkflow,
  | "organizationId"
  | "workspaceId"
  | "userId"
  | "memberId"
  | "context"
  | "scopedRead"
> & {
  read: () => ReturnType<typeof readInvoices>;
  before: Awaited<ReturnType<typeof readInvoices>>;
  target: Draft;
  sibling: Draft;
};

export const withInvoiceWorkflow = async (
  databaseUrl: string,
  run: (fixture: InvoiceFixture) => Promise<void>,
) =>
  await withBillingWorkflow(databaseUrl, "invoices", async (fixture) => {
    const target = await seedDraft(fixture);
    const sibling = await seedDraft(fixture);
    await run({
      organizationId: fixture.organizationId,
      workspaceId: fixture.workspaceId,
      userId: fixture.userId,
      memberId: fixture.memberId,
      context: fixture.context,
      scopedRead: fixture.scopedRead,
      read: async () => await readInvoices(fixture),
      before: {
        invoices: new Set([target.invoice, sibling.invoice]),
        lines: new Set([...target.lines, ...sibling.lines]),
        time: new Set([target.time, sibling.time]),
        expenses: new Set([target.expense, sibling.expense]),
        events: new Set(),
      },
      target,
      sibling,
    });
  });
