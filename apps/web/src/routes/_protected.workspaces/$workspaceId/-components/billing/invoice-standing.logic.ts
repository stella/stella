import { panic } from "better-result";

import type {
  CreditNoteReplacement,
  InvoiceReplacementIssue,
} from "@stll/api-contract";

import type { InvoiceDocumentType } from "@/components/billing/invoice-document-type";
import type { InvoiceStatus } from "@/lib/workspaces/queries/invoices";

import {
  canRecordInvoicePayment,
  invoiceTakesPayments,
} from "./invoice-payments.logic";
import { isOwed } from "./matter-outstanding.logic";

type InvoiceAmounts = {
  documentType: InvoiceDocumentType;
  outstandingAmount: number;
  refundLimit: number | null;
  settlement:
    | { kind: "open" | "paid" | "credited" }
    | { kind: "overpaid"; refundAmount: number };
  status: InvoiceStatus;
  totalAmount: number;
};

type LeadingAmount =
  /** What the client still owes; `total` when it is only part of the invoice. */
  | { type: "due"; amount: number; total: number | null }
  /** What the client gets back. */
  | { type: "refund"; amount: number }
  | { type: "total"; amount: number };

/** The amount an invoice's page leads with. */
export const leadingAmount = (invoice: InvoiceAmounts): LeadingAmount => {
  if (invoice.settlement.kind === "overpaid") {
    return { type: "refund", amount: invoice.settlement.refundAmount };
  }
  if (
    invoiceTakesPayments(invoice.status) &&
    invoice.refundLimit !== null &&
    invoice.refundLimit > 0
  ) {
    return { type: "refund", amount: invoice.refundLimit };
  }
  if (isOwed(invoice)) {
    return {
      type: "due",
      amount: invoice.outstandingAmount,
      total:
        invoice.outstandingAmount === invoice.totalAmount
          ? null
          : invoice.totalAmount,
    };
  }
  return { type: "total", amount: invoice.totalAmount };
};

/** Whether the document was issued and still counts. */
export const ISSUED = {
  draft: false,
  finalized: true,
  sent: true,
  paid: true,
  void: false,
} as const satisfies Record<InvoiceStatus, boolean>;

type LinkedInvoices =
  | { type: "complete"; rows: readonly { status: InvoiceStatus }[] }
  /** Too many to list, so nothing is known of their status. */
  | { type: "overflow" };

type IssuedInvoice = {
  status: InvoiceStatus;
  payments: readonly { voidedAt: string | null }[];
  creditNotes: LinkedInvoices;
  deductedBy: LinkedInvoices;
  lines: readonly { creditedLineId: string | null }[];
  creditNoteReplacement: Pick<CreditNoteReplacement, "type"> | null;
};

const someStand = (linked: LinkedInvoices) =>
  linked.type === "complete" &&
  linked.rows.some(({ status }) => status !== "void");

/**
 * Whether an issued invoice can be voided or reverted to draft: no other
 * record holds it where it is. The server decides this again; see
 * linkedRecordsRefusal in apps/api/src/handlers/invoices/transition.ts.
 */
export const canTakeInvoiceBack = ({
  status,
  payments,
  creditNotes,
  deductedBy,
  lines,
  creditNoteReplacement,
}: IssuedInvoice): boolean =>
  ISSUED[status] &&
  // The invoice issued in place of the credited one relies on this credit.
  creditNoteReplacement?.type !== "issued" &&
  payments.every(({ voidedAt }) => voidedAt !== null) &&
  !someStand(creditNotes) &&
  !someStand(deductedBy) &&
  // A full credit made the work it credits billable again.
  lines.every(({ creditedLineId }) => creditedLineId === null);

export type InvoiceStep =
  "finalize" | "send" | "mark_sent" | "record_payment" | "record_refund";

type InvoiceStepOptions = {
  invoice: Pick<
    InvoiceAmounts,
    "documentType" | "outstandingAmount" | "refundLimit" | "status"
  > & { replacementIssue: Pick<InvoiceReplacementIssue, "type"> | null };
  canUpdate: boolean;
  /** Whether stella can email the invoice. */
  canSend: boolean;
};

/** What the invoice waits for next; null when it is nothing this person can do. */
export const nextInvoiceStep = ({
  invoice,
  canUpdate,
  canSend,
}: InvoiceStepOptions): InvoiceStep | null => {
  if (!canUpdate) {
    return null;
  }
  switch (invoice.status) {
    case "draft":
      // A replacement waits until the invoice it corrects is credited.
      return invoice.replacementIssue === null ||
        invoice.replacementIssue.type === "ready"
        ? "finalize"
        : null;
    case "finalized":
      return canSend ? "send" : "mark_sent";
    case "sent":
      if (!canRecordInvoicePayment(invoice)) {
        return null;
      }
      return invoice.documentType === "credit_note"
        ? "record_refund"
        : "record_payment";
    case "paid":
    case "void":
      return null;
    default:
      invoice.status satisfies never;
      return panic("Unknown invoice status");
  }
};
