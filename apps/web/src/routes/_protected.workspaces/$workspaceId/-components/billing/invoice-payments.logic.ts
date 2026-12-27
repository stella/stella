import type { InvoiceStatus } from "@stll/api-contract";
import { parseLocaleMinorUnits } from "@stll/money";

import type { InvoiceDocumentType } from "@/components/billing/invoice-document-type";

/**
 * An issued invoice takes payments while it is finalized or sent (firms often
 * send invoices outside stella); paid follows from the payments.
 */
export const invoiceTakesPayments = (status: InvoiceStatus) =>
  status === "finalized" || status === "sent";

/** An issued invoice with payments that do not yet settle it. */
export const isPartiallyPaid = (invoice: {
  status: InvoiceStatus;
  paidAmount: number;
}) => invoiceTakesPayments(invoice.status) && invoice.paidAmount > 0;

/** Payments are recorded on a finalized or sent invoice that still owes. */
export const canRecordInvoicePayment = (invoice: {
  status: InvoiceStatus;
  outstandingAmount: number;
  refundLimit: number | null;
  documentType: InvoiceDocumentType;
}) =>
  invoiceTakesPayments(invoice.status) &&
  (invoice.documentType === "credit_note"
    ? (invoice.refundLimit ?? 0) > 0
    : invoice.outstandingAmount > 0);

type PaymentAmountCheck =
  | { type: "ok"; amount: number }
  | { type: "invalid_format" }
  | { type: "not_positive" }
  | { type: "more_than_outstanding" };

/**
 * The payment a person typed, in minor units of the invoice's currency: a
 * positive amount no larger than what the invoice still owes. The server
 * refuses the same overpayment under the invoice lock; this only answers
 * beside the field before a request is sent.
 */
export const checkPaymentAmount = ({
  input,
  currency,
  outstandingAmount,
  unconfirmedAmount,
  locale,
}: {
  input: string;
  currency: string;
  outstandingAmount: number;
  /** The amount of a sent request whose outcome is unknown; 0 when none is. */
  unconfirmedAmount: number;
  locale: string;
}): PaymentAmountCheck => {
  const parsed = parseLocaleMinorUnits({ amount: input, currency, locale });
  if (parsed.isErr()) {
    return parsed.error.reason === "empty"
      ? { type: "not_positive" }
      : { type: "invalid_format" };
  }
  if (parsed.value <= 0) {
    return { type: "not_positive" };
  }
  const amount = parsed.value;
  return amount > outstandingAmount && amount !== unconfirmedAmount
    ? { type: "more_than_outstanding" }
    : { type: "ok", amount };
};
