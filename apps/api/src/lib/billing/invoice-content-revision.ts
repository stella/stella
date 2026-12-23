import { panic } from "better-result";

import { sha256Hex } from "@stll/sha256/bun";
import { stableStringify } from "@stll/stable-stringify";
import type { StableStringifyInput } from "@stll/stable-stringify";

import type { Transaction } from "@/api/db/types";
import { ADVANCE_DEDUCTION_COLUMNS } from "@/api/lib/billing/invoice-advance-deductions";
import {
  INVOICE_DETAIL_RELATIONS,
  INVOICE_DOCUMENT_COLUMNS,
  INVOICE_SELLER_COLUMNS,
} from "@/api/lib/billing/invoice-detail";
import { INVOICE_LINE_COLUMNS } from "@/api/lib/billing/invoice-lines";
import { invoiceInMatter } from "@/api/lib/billing/invoice-scope";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

/**
 * The content revision names what an invoice states: a digest of everything
 * its document prints, in stored form. A reader gets it with the invoice, and
 * issuing takes it back, so nobody issues an invoice they have not seen.
 */

// Its place in the application, not what the document states.
const {
  id: _id,
  organizationId: _organizationId,
  workspaceId: _workspaceId,
  clientId: _clientId,
  status: _status,
  paidAt: _paidAt,
  ...STATED_DOCUMENT_COLUMNS
} = INVOICE_DOCUMENT_COLUMNS;
const STATED_INVOICE_COLUMNS = {
  ...STATED_DOCUMENT_COLUMNS,
  vatAmount: true,
} as const;
const { releasedAt: _releasedAt, ...STATED_LINE_COLUMNS } =
  INVOICE_LINE_COLUMNS;
const { defaultCurrency: _defaultCurrency, ...STATED_SELLER_COLUMNS } =
  INVOICE_SELLER_COLUMNS;

/** What an invoice from before invoice lines states of its attached work. */
const STATED_TIME_ENTRY_COLUMNS = {
  id: true,
  dateWorked: true,
  billedMinutes: true,
  rateAtEntry: true,
  currency: true,
  narrative: true,
  invoiceNarrative: true,
  noCharge: true,
  invoiceAttachment: true,
} as const;
const STATED_EXPENSE_COLUMNS = {
  id: true,
  dateIncurred: true,
  amount: true,
  currency: true,
  category: true,
  description: true,
  invoiceDescription: true,
  billable: true,
  markup: true,
} as const;

type InvoiceContentScope = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  invoiceId: SafeId<"invoice">;
};

const readStatedInvoice = async (
  tx: Transaction,
  { organizationId, workspaceId, invoiceId }: InvoiceContentScope,
) =>
  await tx.query.invoices.findFirst({
    where: {
      id: { eq: invoiceId },
      organizationId: { eq: organizationId },
      RAW: (table) => invoiceInMatter(table, workspaceId),
    },
    columns: { ...INVOICE_DOCUMENT_COLUMNS, vatAmount: true },
    with: INVOICE_DETAIL_RELATIONS,
  });

export type StatedInvoice = NonNullable<
  Awaited<ReturnType<typeof readStatedInvoice>>
>;

const readStatedParties = async (
  tx: Transaction,
  {
    organizationId,
    originalInvoiceId,
    sellerProfileId,
    workspaceId,
  }: Pick<
    StatedInvoice,
    "organizationId" | "originalInvoiceId" | "sellerProfileId" | "workspaceId"
  >,
) => {
  const seller =
    sellerProfileId === null
      ? undefined
      : await tx.query.sellerProfiles.findFirst({
          where: {
            id: { eq: sellerProfileId },
            organizationId: { eq: organizationId },
          },
          columns: INVOICE_SELLER_COLUMNS,
        });
  const original =
    originalInvoiceId === null
      ? undefined
      : await tx.query.invoices.findFirst({
          where: {
            id: { eq: originalInvoiceId },
            organizationId: { eq: organizationId },
          },
          columns: { invoiceNumber: true },
        });
  const matter =
    workspaceId === null
      ? undefined
      : await tx.query.workspaces.findFirst({
          where: {
            id: { eq: workspaceId },
            organizationId: { eq: organizationId },
          },
          columns: { name: true },
        });
  return {
    matterName: matter?.name ?? null,
    seller: seller ?? null,
    originalNumber: original?.invoiceNumber ?? null,
  };
};

type StatedParties = Awaited<ReturnType<typeof readStatedParties>>;

const statedValues = <TColumn extends string>(
  row: Readonly<Record<NoInfer<TColumn>, StableStringifyInput>>,
  columns: Readonly<Record<TColumn, true>>,
): Record<string, StableStringifyInput> =>
  Object.fromEntries(
    Object.entries<StableStringifyInput>(row).filter(([column]) =>
      Object.hasOwn(columns, column),
    ),
  );

const byId = (a: { id: string }, b: { id: string }) => {
  if (a.id === b.id) {
    return 0;
  }
  return a.id < b.id ? -1 : 1;
};

/** The digest itself, over rows in any order. */
export const invoiceContentRevision = (
  invoice: StatedInvoice,
  { matterName, seller, originalNumber }: StatedParties,
): string =>
  sha256Hex(
    stableStringify({
      invoice: statedValues(invoice, STATED_INVOICE_COLUMNS),
      seller:
        seller === null ? null : statedValues(seller, STATED_SELLER_COLUMNS),
      originalNumber,
      lines: invoice.lines.toSorted(byId).map(({ workspace, ...line }) => ({
        ...statedValues(line, STATED_LINE_COLUMNS),
        workspaceName: workspace?.name ?? null,
      })),
      advanceDeductions: invoice.advanceDeductions
        .toSorted(byId)
        .map((deduction) => statedValues(deduction, ADVANCE_DEDUCTION_COLUMNS)),
      // Later invoices state attached work through their lines only.
      attachedWork:
        invoice.netAmount === null
          ? {
              matterName,
              timeEntries: invoice.timeEntries
                .toSorted(byId)
                .map((entry) => statedValues(entry, STATED_TIME_ENTRY_COLUMNS)),
              expenses: invoice.expenses
                .toSorted(byId)
                .map((expense) =>
                  statedValues(expense, STATED_EXPENSE_COLUMNS),
                ),
            }
          : null,
    }),
  );

/** The revision of an invoice the caller has just read in this transaction. */
export const revisionOfReadInvoice = async (
  tx: Transaction,
  invoice: StatedInvoice,
): Promise<string> =>
  invoiceContentRevision(invoice, await readStatedParties(tx, invoice));

/** The invoice as stored now, with its revision; null when it is not visible. */
export const readInvoiceContent = async (
  tx: Transaction,
  scope: InvoiceContentScope,
): Promise<{ invoice: StatedInvoice; revision: string } | null> => {
  const invoice = await readStatedInvoice(tx, scope);
  return invoice === undefined
    ? null
    : { invoice, revision: await revisionOfReadInvoice(tx, invoice) };
};

/** The revision of an invoice this transaction has just written. */
export const readWrittenInvoiceRevision = async (
  tx: Transaction,
  scope: InvoiceContentScope,
): Promise<string> => {
  const content = await readInvoiceContent(tx, scope);
  return content?.revision ?? panic("A written invoice cannot be read back");
};

/** Never names the current revision: the caller has to read the invoice. */
export const invoiceContentChanged = () =>
  new HandlerError({
    status: 409,
    code: "invoice_changed",
    message: "The invoice changed since it was read",
    hint: "Read the invoice again (invoices.get, or list_invoices in full), check what it states, then finalize with the contentRevision of that read.",
  });
