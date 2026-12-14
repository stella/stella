import { panic, Result } from "better-result";
import { and, asc, eq } from "drizzle-orm";

import { compareCodeUnit } from "@stll/collation";

import { resultTx, type SafeDb } from "@/api/db/safe-db";
import {
  INVOICE_STATUS,
  invoicePayments,
  invoices,
  type InvoiceStatus,
} from "@/api/db/schema";
import {
  recordInvoicePayment,
  voidInvoicePayment,
} from "@/api/lib/billing/invoice-payments";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

export const INVOICE_TOTAL = 10_000;
export const PAYMENT_DAY = "2026-06-24";
export const PAYMENT_TIME = new Date(`${PAYMENT_DAY}T12:00:00Z`);

export type IssuedStatus =
  typeof INVOICE_STATUS.FINALIZED | typeof INVOICE_STATUS.SENT;

export type PaymentAction =
  | { type: "record" | "interrupt"; amount: number; transfer: string }
  | { type: "void"; transfer: string };

type LedgerEntry = { transfer: string; amount: number; voided: boolean };
type PaymentSnapshot = {
  status: InvoiceStatus;
  hasPaidDate: boolean;
  ledger: readonly LedgerEntry[];
  outcome: number | null;
};

export const initialPaymentSnapshot = (
  status: IssuedStatus,
): PaymentSnapshot => ({
  status,
  hasPaidDate: false,
  ledger: [],
  outcome: null,
});

export const transferFor = (step: number) =>
  `TR-${String(step).padStart(3, "0")}`;

const INTERRUPTED = new HandlerError({
  status: 503,
  code: "upstream_unavailable",
  message: "The payment transaction was interrupted before commit",
});

/** Drive the same transaction wrapper as the record and void handlers. */
export const createPaymentWorkflow =
  (safeDb: SafeDb, scope: Parameters<typeof recordInvoicePayment>[1]) =>
  async (action: PaymentAction): Promise<PaymentSnapshot> => {
    const result = await resultTx(safeDb, async (tx) => {
      if (action.type === "void") {
        // Select the payment by the request's original reference. An old
        // void must keep targeting it even after a replacement is recorded.
        const [payment] = await tx
          .select({ id: invoicePayments.id })
          .from(invoicePayments)
          .where(
            and(
              eq(invoicePayments.invoiceId, scope.invoiceId),
              eq(invoicePayments.reference, action.transfer),
            ),
          )
          .limit(1);
        if (!payment) {
          return panic("The payment schedule targeted an unrecorded transfer");
        }
        return await voidInvoicePayment(tx, scope, payment.id);
      }
      const recorded = await recordInvoicePayment(tx, scope, {
        amount: action.amount,
        paidOn: PAYMENT_DAY,
        method: "bank_transfer",
        reference: action.transfer,
        note: null,
      });
      return action.type === "interrupt" && recorded.isOk()
        ? Result.err(INTERRUPTED)
        : recorded;
    });
    const outcome = result.match({
      ok: () => 200,
      err: (error) => {
        if (HandlerError.is(error)) {
          return error.status;
        }
        throw error;
      },
    });
    return (
      await safeDb(async (tx) => {
        const [invoice] = await tx
          .select({ status: invoices.status, paidAt: invoices.paidAt })
          .from(invoices)
          .where(eq(invoices.id, scope.invoiceId));
        if (!invoice) {
          return panic("The scheduled invoice is missing");
        }
        const payments = await tx
          .select({
            transfer: invoicePayments.reference,
            amount: invoicePayments.amount,
            voidedAt: invoicePayments.voidedAt,
          })
          .from(invoicePayments)
          .where(eq(invoicePayments.invoiceId, scope.invoiceId))
          .orderBy(asc(invoicePayments.reference));
        return {
          status: invoice.status,
          hasPaidDate: invoice.paidAt !== null,
          ledger: payments.map(({ transfer, amount, voidedAt }) => ({
            transfer:
              transfer ?? panic("A scheduled payment lost its reference"),
            amount,
            voided: voidedAt !== null,
          })),
          outcome,
        };
      })
    ).unwrap();
  };

/** A ledger oracle whose only state is the transfer history. */
export const nextPaymentSnapshot = (
  previous: PaymentSnapshot,
  action: PaymentAction,
  issuedStatus: IssuedStatus,
): PaymentSnapshot => {
  let ledger = previous.ledger;
  let outcome = 200;
  const amountPaid = (entries: readonly LedgerEntry[]) =>
    entries.reduce((sum, entry) => sum + (entry.voided ? 0 : entry.amount), 0);
  if (action.type === "void") {
    if (
      ledger.some(
        ({ transfer, voided }) => transfer === action.transfer && !voided,
      )
    ) {
      ledger = ledger.map((entry) =>
        entry.transfer === action.transfer ? { ...entry, voided: true } : entry,
      );
    } else {
      outcome = 404;
    }
  } else if (amountPaid(ledger) + action.amount > INVOICE_TOTAL) {
    outcome = 409;
  } else if (action.type === "interrupt") {
    outcome = 503;
  } else {
    ledger = [
      ...ledger,
      { transfer: action.transfer, amount: action.amount, voided: false },
    ].toSorted((left, right) => compareCodeUnit(left.transfer, right.transfer));
  }
  const settled = amountPaid(ledger) === INVOICE_TOTAL;
  return {
    status: settled ? INVOICE_STATUS.PAID : issuedStatus,
    hasPaidDate: settled,
    ledger,
    outcome,
  };
};
