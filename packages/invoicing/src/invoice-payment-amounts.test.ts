import { describe, expect, test } from "bun:test";

import { INVOICE_STATUSES } from "@stll/api-contract/billing";
import { cents } from "@stll/money";

import {
  invoiceOverpaymentTotals,
  invoicePaymentBreakdown,
  invoicePaymentDays,
  invoicePaymentState,
  invoiceReceivableTotals,
  type InvoiceSettlement,
  invoiceSettlement,
  isInvoiceSettled,
} from "./invoice-payment-amounts";

test("a zero total is settled only once sent or paid, and states so only then", () => {
  const states = INVOICE_STATUSES.map((status) => [
    status,
    invoicePaymentState({
      documentType: "invoice",
      status,
      totalAmount: 0,
      paidAmount: 0,
      creditedAmount: 0,
    }),
  ]);
  expect(Object.fromEntries(states)).toEqual(
    Object.fromEntries(
      INVOICE_STATUSES.map((status) => [
        status,
        status === "sent" || status === "paid"
          ? { status: "settled" }
          : { status: "not_payable" },
      ]),
    ),
  );
});

type Standing = {
  what: string;
  total: number;
  paid: number;
  credited: number;
  status?: "paid";
  settlement: InvoiceSettlement;
  /** What the client is asked for: an amount, "settled", or nothing. */
  asks: number | "settled" | "nothing";
};

const OPEN = { kind: "open" } as const;
const PAID = { kind: "paid" } as const;
const CREDITED = { kind: "credited" } as const;

// Amounts sit one minor unit either side of each rule.
const STANDINGS: Standing[] = [
  {
    what: "nothing paid",
    total: 1000,
    paid: 0,
    credited: 0,
    settlement: OPEN,
    asks: 1000,
  },
  {
    what: "one unit short",
    total: 1000,
    paid: 999,
    credited: 0,
    settlement: OPEN,
    asks: 1,
  },
  {
    what: "paid exactly",
    total: 1000,
    paid: 1000,
    credited: 0,
    settlement: PAID,
    asks: "settled",
  },
  {
    what: "one unit over",
    total: 1000,
    paid: 1001,
    credited: 0,
    settlement: { kind: "overpaid", refundAmount: cents(1) },
    asks: "settled",
  },
  {
    what: "the smallest invoice, unpaid",
    total: 1,
    paid: 0,
    credited: 0,
    settlement: OPEN,
    asks: 1,
  },
  {
    what: "the smallest invoice, paid",
    total: 1,
    paid: 1,
    credited: 0,
    settlement: PAID,
    asks: "settled",
  },
  {
    what: "partly credited, rest unpaid",
    total: 1000,
    paid: 0,
    credited: 400,
    settlement: OPEN,
    asks: 600,
  },
  {
    what: "partly credited, rest paid",
    total: 1000,
    paid: 600,
    credited: 400,
    settlement: PAID,
    asks: "settled",
  },
  {
    what: "fully credited, no money received",
    total: 1000,
    paid: 0,
    credited: 1000,
    settlement: CREDITED,
    asks: "nothing",
  },
  {
    what: "paid, then fully credited",
    total: 1000,
    paid: 1000,
    credited: 1000,
    settlement: { kind: "overpaid", refundAmount: cents(1000) },
    asks: "settled",
  },
  {
    what: "marked paid before payments were recorded",
    total: 1000,
    paid: 0,
    credited: 0,
    status: "paid",
    settlement: PAID,
    asks: 1000,
  },
  {
    what: "marked paid, but the payment recorded is short",
    total: 1000,
    paid: 1,
    credited: 0,
    status: "paid",
    settlement: OPEN,
    asks: 999,
  },
  {
    what: "marked paid, but partly credited with no payment",
    total: 1000,
    paid: 0,
    credited: 1,
    status: "paid",
    settlement: OPEN,
    asks: 999,
  },
  {
    what: "a zero total, sent",
    total: 0,
    paid: 0,
    credited: 0,
    settlement: OPEN,
    asks: "settled",
  },
  {
    what: "a zero total, marked paid",
    total: 0,
    paid: 0,
    credited: 0,
    status: "paid",
    settlement: PAID,
    asks: "settled",
  },
];

const expectedState = (asks: Standing["asks"]) => {
  if (typeof asks === "number") {
    return { status: "due", amountMinor: cents(asks) };
  }
  return { status: asks === "settled" ? "settled" : "not_payable" };
};

describe("how an issued invoice stands", () => {
  test.each(STANDINGS)(
    "$what",
    ({ total, paid, credited, status, settlement, asks }) => {
      const balance = {
        status: status ?? ("sent" as const),
        totalAmount: total,
        paidAmount: paid,
        creditedAmount: credited,
      };
      expect(invoiceSettlement(balance)).toEqual(settlement);
      expect(isInvoiceSettled(balance)).toBe(asks === "settled");
      expect(
        invoicePaymentState({ ...balance, documentType: "invoice" }),
      ).toEqual<unknown>(expectedState(asks));
    },
  );

  test("a credit note is settled by its refund and never asks for payment", () => {
    const creditNote = (paidAmount: number) => ({
      status: "sent" as const,
      totalAmount: -500,
      paidAmount,
      creditedAmount: 0,
    });
    expect(invoiceSettlement(creditNote(499))).toEqual(OPEN);
    expect(invoiceSettlement(creditNote(500))).toEqual(PAID);
    expect(
      invoicePaymentState({ ...creditNote(0), documentType: "credit_note" }),
    ).toEqual({ status: "not_payable" });
  });
});

test("overpayments count only backed excess and refuse unsafe currency totals", () => {
  const high = Number.MAX_SAFE_INTEGER;
  const euro = { currency: "EUR", paidAmount: high, refundAmount: high };
  const last = { currency: "EUR", paidAmount: 20, refundAmount: 1 };
  expect(invoiceOverpaymentTotals([])).toEqual([]);
  expect(
    invoiceOverpaymentTotals([euro, { ...last, currency: "USD" }]),
  ).toEqual([
    { currency: "EUR", amountCents: cents(high) },
    { currency: "USD", amountCents: cents(1) },
  ]);
  for (const invalid of [
    [euro, last],
    [last, euro],
    [{ ...last, currency: "" }],
    [{ ...last, paidAmount: high + 1 }],
    [{ ...last, paidAmount: 0 }],
    [{ ...last, refundAmount: 1.5 }],
    [{ ...last, refundAmount: 0 }],
    [{ ...last, refundAmount: -1 }],
  ]) {
    expect(invoiceOverpaymentTotals(invalid)).toBeNull();
  }
});

test("receivables refuse invalid amounts and protect each currency at the safe integer limit", () => {
  const today = "2026-12-10";
  const high = {
    currency: "CZK",
    dueDate: "2026-12-09",
    outstandingAmount: Number.MAX_SAFE_INTEGER,
  };
  const last = { ...high, outstandingAmount: 1 };
  expect(invoiceReceivableTotals([high, last], today)).toBeNull();
  expect(invoiceReceivableTotals([last, high], today)).toBeNull();
  const full = invoiceReceivableTotals(
    [high, { ...high, currency: "EUR" }],
    today,
  );
  expect(full?.overdueCount).toBe(2);
  expect(full?.overdueAmounts).toEqual([
    { currency: "CZK", amountCents: cents(Number.MAX_SAFE_INTEGER) },
    { currency: "EUR", amountCents: cents(Number.MAX_SAFE_INTEGER) },
  ]);
  expect(full?.amounts).toEqual(full?.overdueAmounts);
  for (const outstandingAmount of [
    0,
    -1,
    0.1,
    Number.NaN,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    expect(
      invoiceReceivableTotals([{ ...high, outstandingAmount }], today),
    ).toBeNull();
  }
  expect(
    invoiceReceivableTotals([{ ...last, currency: "" }], today),
  ).toBeNull();
});

test("payment method totals reject duplicate rows and unsafe gross amounts even when the net is zero", () => {
  const max = Number.MAX_SAFE_INTEGER;
  const receipt = { id: "p1", method: "card", amount: max } as const;
  const refund = { id: "p2", method: "cash", amount: -max } as const;
  expect(invoicePaymentBreakdown([receipt, refund])).toMatchObject({
    received: max,
    refunded: max,
  });
  for (const extra of [
    { ...receipt, id: "p3", amount: -1 },
    { ...refund, id: "p4", amount: 1 },
    { ...refund, amount: -1 },
  ]) {
    expect(invoicePaymentBreakdown([receipt, refund, extra])).toBeNull();
  }
  for (const amount of [0, 0.1, max + 1, -max - 1]) {
    expect(invoicePaymentBreakdown([{ ...receipt, amount }])).toBeNull();
  }
});

test("a second day cannot hide a duplicate or an overflowing monthly amount", () => {
  const card = {
    id: "p1",
    method: "card",
    amount: Number.MAX_SAFE_INTEGER,
    paidOn: "2026-03-01",
  } as const;
  const next = { ...card, paidOn: "2026-03-02", amount: 1 };
  expect(invoicePaymentDays([card, next])).toBeNull();
  expect(invoicePaymentDays([card, { ...next, id: "p2" }])).toBeNull();
  expect(invoicePaymentDays([{ ...card, amount: 1 }, next])).toBeNull();
  for (const paidOn of [
    "2026-02-29",
    "2026-01-03T00:00:00Z",
    "0000-01-03",
    "",
  ]) {
    expect(invoicePaymentDays([{ ...card, paidOn }])).toBeNull();
  }
});
