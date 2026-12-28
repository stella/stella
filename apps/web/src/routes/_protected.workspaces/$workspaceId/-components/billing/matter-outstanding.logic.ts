import type { InvoiceStatus } from "@stll/api-contract";
import { invoicePastDue } from "@stll/invoicing/payment-amounts";
import { invoiceReceivableAging } from "@stll/invoicing/receivable-aging";

import type { InvoiceDocumentType } from "@/components/billing/invoice-document-type";

import { invoiceTakesPayments } from "./invoice-payments.logic";

type InvoiceBalance = {
  id: string;
  dueDate: string | null;
  currency: string;
  documentType: InvoiceDocumentType;
  /** This matter's part of the total; the whole of it on the matter's own
   *  invoice. */
  matterShare: number;
  outstandingAmount: number;
  status: InvoiceStatus;
  totalAmount: number;
};

/** Whether the client still owes on the invoice. */
export const isOwed = ({
  documentType,
  outstandingAmount,
  status,
}: Pick<InvoiceBalance, "documentType" | "outstandingAmount" | "status">) =>
  invoiceTakesPayments(status) &&
  documentType !== "credit_note" &&
  outstandingAmount > 0;

/** Whether the client still owes on the invoice after the day it was due. */
export const isOverdue = (
  invoice: Pick<
    InvoiceBalance,
    "documentType" | "outstandingAmount" | "status" | "dueDate"
  >,
  today: string,
): boolean =>
  isOwed(invoice) && invoicePastDue({ dueDate: invoice.dueDate, today });

type MatterOutstanding =
  | ({ type: "known" } & NonNullable<
      ReturnType<typeof invoiceReceivableAging<InvoiceBalance>>
    >)
  | { type: "unknown" };

/**
 * What clients still owe on the matter's issued invoices, one amount per
 * currency. Drafts and void invoices are not owed, and what a credit note
 * leaves open is owed to the client instead.
 *
 * Payments are recorded on whole invoices, so how much of a partly billed
 * matter is still owed cannot be told where one invoice covers several
 * matters; nor can a sum be, while invoices are still to be loaded.
 */
export const matterOutstanding = (
  invoices: readonly InvoiceBalance[],
  { complete, today }: { complete: boolean; today: string },
): MatterOutstanding => {
  if (
    !complete ||
    new Set(invoices.map(({ id }) => id)).size !== invoices.length
  ) {
    return { type: "unknown" };
  }
  const owed = invoices.filter(isOwed);
  if (owed.some((invoice) => invoice.matterShare !== invoice.totalAmount)) {
    return { type: "unknown" };
  }
  const totals = invoiceReceivableAging(owed, today);
  return totals ? { type: "known", ...totals } : { type: "unknown" };
};
