import { panic } from "better-result";

import {
  INVOICE_PAYMENT_METHODS,
  INVOICE_STATUS,
  type InvoicePaymentMethod,
  type InvoiceStatus,
} from "@stll/api-contract/billing";
import { cents, type CentsAmount, MoneyTotals } from "@stll/money";
import { parsePlainDate } from "@stll/time";

import type { InvoiceDocumentType } from "./types";

/**
 * What a document settles: the amount owed on an invoice, the refund owed on
 * a credit note (whose total is negative). Payments are always positive.
 */
const payableAmount = (totalAmount: number) => Math.abs(totalAmount);

declare const amountDueBrand: unique symbol;

/**
 * What a client may still pay on a document: its payable total less the
 * credit notes issued against it and the payments recorded on it. Only
 * `invoiceAmountDue` makes one, so every client-facing payment request (the
 * PDF payment block, the link page with its QR code, the email) states the
 * amount `invoicePaymentAmounts` reports as outstanding, never the total.
 */
export type AmountDue = CentsAmount & { readonly [amountDueBrand]: true };

const isAmountDue = (_amount: CentsAmount): _amount is AmountDue => true;

type InvoiceBalanceInput = {
  totalAmount: number;
  paidAmount: number;
  /**
   * What issued credit notes take off the original
   * (`invoiceCreditedAmountSql`); a credit note is never credited itself.
   */
  creditedAmount: number;
};

const outstandingOf = ({
  totalAmount,
  paidAmount,
  creditedAmount,
}: InvoiceBalanceInput) =>
  cents(Math.max(0, payableAmount(totalAmount) - creditedAmount - paidAmount));

/** The amount a client may still pay, for documents and messages sent to them. */
export const invoiceAmountDue = (balance: InvoiceBalanceInput): AmountDue => {
  const outstanding = outstandingOf(balance);
  return isAmountDue(outstanding)
    ? outstanding
    : panic("Outstanding amounts are amounts due");
};

/** The plain minor-unit amount of an amount due, for API responses. */
export const amountDueCents = (amount: AmountDue): CentsAmount => amount;

/**
 * How an issued document stands, from its payments and the credit notes
 * issued against it. Only payments make it `paid`: a document its credit
 * notes cover alone is `credited`, with no payment and no payment date, so a
 * credit can never be counted, exported or shown as money received.
 * `overpaid` is a document whose payments exceed what the credit notes leave
 * of it; the client is owed `refundAmount`.
 */
export type InvoiceSettlement =
  | { kind: "open" }
  | { kind: "paid" }
  | { kind: "credited" }
  | { kind: "overpaid"; refundAmount: CentsAmount };

type InvoiceSettlementInput = InvoiceBalanceInput & { status: InvoiceStatus };

/** The settlement of one document; see `InvoiceSettlement`. */
export const invoiceSettlement = ({
  totalAmount,
  paidAmount,
  creditedAmount,
  status,
}: InvoiceSettlementInput): InvoiceSettlement => {
  const payable = payableAmount(totalAmount);
  const remaining = Math.max(0, payable - creditedAmount);
  if (paidAmount > remaining) {
    return { kind: "overpaid", refundAmount: cents(paidAmount - remaining) };
  }
  if (
    status === INVOICE_STATUS.PAID &&
    paidAmount === 0 &&
    creditedAmount === 0
  ) {
    // Settled without a payment row: a zero document once sent, or one
    // marked paid before payments were recorded (until its backfill).
    return { kind: "paid" };
  }
  if (payable === 0) {
    return { kind: "open" };
  }
  if (remaining === 0) {
    return { kind: "credited" };
  }
  return paidAmount === remaining ? { kind: "paid" } : { kind: "open" };
};

/** The paid and outstanding amounts and the settlement an invoice read exposes. */
export const invoicePaymentAmounts = (balance: InvoiceSettlementInput) => ({
  paidAmount: cents(balance.paidAmount),
  outstandingAmount: outstandingOf(balance),
  settlement: invoiceSettlement(balance),
});

/**
 * Whether payments settle a document in this status: they cover what its
 * issued credit notes leave of a nonzero total (a credit alone never settles
 * it), while a zero total owes nothing yet counts as settled only once the
 * invoice was sent (or is already paid), never merely by being issued.
 */
export const isInvoiceSettled = ({
  totalAmount,
  paidAmount,
  creditedAmount,
  status,
}: InvoiceSettlementInput) =>
  totalAmount === 0
    ? status === INVOICE_STATUS.SENT || status === INVOICE_STATUS.PAID
    : paidAmount > 0 &&
      paidAmount >= Math.max(0, payableAmount(totalAmount) - creditedAmount);

export type InvoicePaymentState =
  | { status: "not_payable" }
  | { status: "settled" }
  | { status: "due"; amountMinor: AmountDue };

/**
 * What a document states about payment: the amount still due after its
 * payments and issued credit notes, settled by the same rule as the
 * invoice's status. Nothing outstanding on an unsettled document (a zero
 * total not yet sent, an invoice its credit notes cover) states nothing.
 */
export const invoicePaymentState = (
  balance: InvoiceSettlementInput & { documentType: InvoiceDocumentType },
): InvoicePaymentState => {
  if (balance.documentType === "credit_note") {
    return { status: "not_payable" };
  }
  const amountDue = invoiceAmountDue(balance);
  if (amountDue > 0) {
    return { status: "due", amountMinor: amountDue };
  }
  return isInvoiceSettled(balance)
    ? { status: "settled" }
    : { status: "not_payable" };
};

export type InvoicePaymentSource = {
  origin: "recorded" | "legacy";
  method: InvoicePaymentMethod;
  paidOn: string;
};

/** A repaired settlement establishes the balance alone. */
export const invoicePaymentEvidence = ({
  origin,
  method,
  paidOn,
}: InvoicePaymentSource) =>
  origin === "recorded"
    ? { kind: "recorded" as const, method, paidOn }
    : { kind: "settlement" as const };

/** Receipts increase cash. Payments on credit notes are refunds. */
export const signedInvoicePayment = (
  documentType: InvoiceDocumentType,
  amount: number,
) => (documentType === "credit_note" ? 0 - amount : amount);

/** The sum of the non-voided payments among an invoice's loaded payments. */
export const paidAmountOf = (
  payments: readonly { amount: number; voidedAt: Date | null }[],
) => {
  let paid = 0;
  for (const payment of payments) {
    if (payment.voidedAt === null) {
      paid += payment.amount;
    }
  }
  return paid;
};

/** Compare ISO calendar dates in the caller's billing day. An undated
 * receivable contributes to the balance, never to the overdue subset. */
export const invoicePastDue = ({
  dueDate,
  today,
}: {
  dueDate: string | null;
  today: string;
}) => dueDate !== null && dueDate < today;

export type OpenReceivable = {
  currency: string;
  dueDate: string | null;
  outstandingAmount: number;
};

const positiveCurrencyTotals = <T extends { currency: string }>(
  balances: readonly T[],
  amountOf: (balance: T) => number,
) => {
  const totals = new MoneyTotals();
  // MoneyTotals requires safe sums. Only inspect the running currency
  // balance for sets large enough to overflow.
  const limit = Math.floor(
    Number.MAX_SAFE_INTEGER / Math.max(1, balances.length),
  );
  const checkRunning = balances.some((row) => amountOf(row) > limit);
  for (const row of balances) {
    const { currency } = row;
    const amount = amountOf(row);
    if (!currency || !Number.isSafeInteger(amount) || amount <= 0) {
      return null;
    }
    if (checkRunning) {
      for (const current of totals.entries()) {
        if (
          current.currency === currency &&
          amount > Number.MAX_SAFE_INTEGER - current.amountCents
        ) {
          return null;
        }
      }
    }
    totals.add(currency, cents(amount));
  }
  return totals.entries();
};

/** Remaining excess on the originals, after recorded refunds. The caller
 * attributes each original once. Never add credit notes or offset debts. */
export const invoiceOverpaymentTotals = (
  balances: readonly {
    currency: string;
    paidAmount: number;
    refundAmount: number;
  }[],
) => {
  if (
    balances.some(
      ({ paidAmount, refundAmount }) =>
        !Number.isSafeInteger(paidAmount) || refundAmount > paidAmount,
    )
  ) {
    return null;
  }
  return positiveCurrencyTotals(balances, (row) => row.refundAmount);
};

/** Sum open client balances after attribution and credits. The caller
 * determines which documents are owed. Refunds cannot offset receivables. */
export const invoiceReceivableTotals = (
  balances: readonly OpenReceivable[],
  today: string,
) => {
  const amounts = positiveCurrencyTotals(
    balances,
    (row) => row.outstandingAmount,
  );
  if (!amounts) {
    return null;
  }
  // Overdue entries are a subset of the checked positive totals.
  const overdue = new MoneyTotals();
  let overdueCount = 0;
  for (const { currency, dueDate, outstandingAmount } of balances) {
    if (invoicePastDue({ dueDate, today })) {
      overdue.add(currency, cents(outstandingAmount));
      overdueCount += 1;
    }
  }
  return {
    amounts,
    overdueAmounts: overdue.entries(),
    overdueCount,
  };
};

/**
 * The original's position if this signed draft were its next issued credit.
 * A refund reduces the excess but never releases the original credit's
 * share of the invoice. Do not recover the gross by adding the refund back:
 * the effective credit can include an adjustment for historical payments.
 */
export const invoiceCreditPreview = ({
  original,
  creditAmount,
}: {
  original: InvoiceSettlementInput & {
    refundedAmount: number;
    /** Issued credits before refunds. Required after any refund. */
    grossCreditedAmount?: number | null;
  };
  creditAmount: number;
}) => {
  const {
    status,
    totalAmount,
    creditedAmount,
    paidAmount,
    refundedAmount,
    grossCreditedAmount = refundedAmount === 0 ? creditedAmount : null,
  } = original;
  if (
    (status !== INVOICE_STATUS.FINALIZED &&
      status !== INVOICE_STATUS.SENT &&
      status !== INVOICE_STATUS.PAID) ||
    grossCreditedAmount === null ||
    ![
      totalAmount,
      paidAmount,
      creditedAmount,
      creditAmount,
      refundedAmount,
      grossCreditedAmount,
    ].every(Number.isSafeInteger) ||
    totalAmount <= 0 ||
    paidAmount < 0 ||
    creditedAmount < 0 ||
    refundedAmount < 0 ||
    grossCreditedAmount > totalAmount ||
    grossCreditedAmount < refundedAmount ||
    creditedAmount !== grossCreditedAmount - refundedAmount ||
    (refundedAmount > 0 &&
      (paidAmount > totalAmount ||
        refundedAmount > paidAmount - (totalAmount - grossCreditedAmount))) ||
    creditAmount >= 0 ||
    -creditAmount > totalAmount - grossCreditedAmount ||
    (status === INVOICE_STATUS.PAID &&
      (paidAmount === 0 || paidAmount < totalAmount - creditedAmount))
  ) {
    return null;
  }

  return {
    current: invoicePaymentAmounts(original),
    projected: invoicePaymentAmounts({
      totalAmount,
      paidAmount,
      status,
      creditedAmount: creditedAmount - creditAmount,
    }),
  };
};

/**
 * What a new entry would leave of the available amount, in minor units.
 * A refund uses the refundable limit on the original, which can be lower
 * than the credit note's outstanding amount. A replay is not a new entry.
 */
export const invoicePaymentRemainder = ({
  available,
  amount,
}: {
  available: number;
  amount: number;
}): CentsAmount | null =>
  Number.isSafeInteger(available) &&
  Number.isSafeInteger(amount) &&
  amount > 0 &&
  amount <= available
    ? cents(available - amount)
    : null;

/**
 * A void removes a recorded refund from a fixed total. On a credit note,
 * the part not recorded as refunded can exceed what the original allows
 * the firm to refund. The original shares its excess across credit notes.
 */
export const invoiceRefundReversal = ({
  totalAmount,
  recordedAmount,
  amount,
}: {
  totalAmount: number;
  recordedAmount: number;
  amount: number;
}) => {
  const after = invoicePaymentRemainder({ available: recordedAmount, amount });
  if (
    after === null ||
    !Number.isSafeInteger(totalAmount) ||
    totalAmount < recordedAmount
  ) {
    return null;
  }
  return {
    recordedAmount: after,
    unrecordedAmount: cents(totalAmount - after),
  };
};

/**
 * Removing a receipt reduces any excess first. Only the rest becomes due.
 * Work from the displayed balance so issued credits stay in effect. This
 * projects no refund, status transition or permission to void.
 */
export const invoicePaymentReversal = ({
  paidAmount,
  outstandingAmount,
  settlement,
  amount,
}: {
  paidAmount: number;
  outstandingAmount: number;
  settlement: InvoiceSettlement;
  amount: number;
}) => {
  const after = invoicePaymentRemainder({ available: paidAmount, amount });
  const excess = settlement.kind === "overpaid" ? settlement.refundAmount : 0;
  if (
    after === null ||
    !Number.isSafeInteger(outstandingAmount) ||
    !Number.isSafeInteger(excess) ||
    !Number.isSafeInteger(paidAmount + outstandingAmount) ||
    outstandingAmount < 0 ||
    excess < 0 ||
    excess > paidAmount ||
    settlement.kind === "credited" ||
    (settlement.kind === "open") !== outstandingAmount > 0 ||
    (settlement.kind === "overpaid") !== excess > 0
  ) {
    return null;
  }
  return {
    paidAmount: after,
    outstandingAmount: cents(outstandingAmount + Math.max(0, amount - excess)),
    excessAmount: cents(Math.max(0, excess - amount)),
  };
};

type AllocationShare = { id: string; amount: number };

const allocationTotal = (shares: readonly AllocationShare[]) => {
  const seen = new Set<string>();
  let total = 0;
  for (const { id, amount } of shares) {
    if (
      !id.trim() ||
      seen.has(id) ||
      !Number.isSafeInteger(amount) ||
      amount <= 0
    ) {
      return null;
    }
    seen.add(id);
    total += amount;
    if (!Number.isSafeInteger(total)) {
      return null;
    }
  }
  return total;
};

/**
 * What a set of positive allocations would leave or exceed, in minor units
 * of one currency. Replacing a set releases its shares first. Each source
 * contributes once per set. Individual limits still apply.
 */
export const invoiceAllocationBalance = ({
  available,
  replacing = [],
  shares,
}: {
  available: number;
  replacing?: readonly AllocationShare[];
  shares: readonly AllocationShare[];
}) => {
  const prior = allocationTotal(replacing);
  const total = allocationTotal(shares);
  if (
    !Number.isSafeInteger(available) ||
    available < 0 ||
    prior === null ||
    total === null ||
    !Number.isSafeInteger(available + prior)
  ) {
    return null;
  }
  const difference = available + prior - total;
  return difference < 0
    ? { kind: "excess" as const, amount: cents(-difference) }
    : { kind: "remaining" as const, amount: cents(difference) };
};

type SignedPayment = {
  id: string;
  method: InvoicePaymentMethod;
  amount: number;
};

/** Reconcile one seller and currency at a time. Active receipt rows are
 * positive and actual refunds negative. Neither side offsets the other. */
export const invoicePaymentBreakdown = (payments: readonly SignedPayment[]) => {
  const seen = new Set<string>();
  const totals = new Map(
    INVOICE_PAYMENT_METHODS.map((method) => {
      const row = { method, received: 0, refunded: 0 };
      return [method, row] as const;
    }),
  );
  let received = 0;
  let refunded = 0;
  for (const { id, method, amount } of payments) {
    const row = totals.get(method);
    if (
      !row ||
      !id ||
      seen.has(id) ||
      !Number.isSafeInteger(amount) ||
      amount === 0
    ) {
      return null;
    }
    seen.add(id);
    if (amount > 0) {
      received += amount;
      row.received += amount;
    } else {
      refunded -= amount;
      row.refunded -= amount;
    }
  }
  // The method totals are subsets of the two nondecreasing gross magnitudes.
  if (!Number.isSafeInteger(received) || !Number.isSafeInteger(refunded)) {
    return null;
  }
  return {
    received,
    refunded,
    methods: [...totals.values()].filter(
      (row) => row.received > 0 || row.refunded > 0,
    ),
  };
};

/** Reconcile the complete set before grouping. A payment must have one
 * identity across all days, including when a single day would fit but the
 * total would not. Use the recorded calendar day, never the invoice date. */
export const invoicePaymentDays = (
  payments: readonly (SignedPayment & { paidOn: string })[],
) => {
  const totals = invoicePaymentBreakdown(payments);
  if (!totals) {
    return null;
  }
  const days = [];
  for (const [paidOn, rows] of Map.groupBy(payments, (row) => row.paidOn)) {
    const date = parsePlainDate(paidOn);
    if (!date || date.year < 1) {
      return null;
    }
    const daily = invoicePaymentBreakdown(rows);
    if (!daily) {
      return null;
    }
    days.push({ paidOn, ...daily });
  }
  days.sort((a, b) => a.paidOn.localeCompare(b.paidOn));
  return { ...totals, days };
};
