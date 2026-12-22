import { expect, test } from "bun:test";

import { INVOICE_STATUSES } from "@stll/api-contract/billing";
import { cents } from "@stll/money";

import {
  invoicePaymentState,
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

test("the document state follows the same settled rule as the invoice status", () => {
  for (const status of INVOICE_STATUSES) {
    for (const [totalAmount, paidAmount] of [
      [0, 0],
      [100, 0],
      [100, 40],
      [100, 100],
      [100, 150],
    ] as const) {
      const state = invoicePaymentState({
        documentType: "invoice",
        status,
        totalAmount,
        paidAmount,
        creditedAmount: 0,
      });
      expect(state.status === "settled").toBe(
        isInvoiceSettled({
          totalAmount,
          paidAmount,
          creditedAmount: 0,
          status,
        }),
      );
      expect(state).toEqual(
        paidAmount < totalAmount
          ? { status: "due", amountMinor: cents(totalAmount - paidAmount) }
          : expect.anything(),
      );
    }
  }
});

test("a credit note asks for no payment whatever its balance", () => {
  expect(
    invoicePaymentState({
      documentType: "credit_note",
      status: "sent",
      totalAmount: -500,
      paidAmount: 0,
      creditedAmount: 0,
    }),
  ).toEqual({ status: "not_payable" });
});

test("issued credit notes reduce what is due, and only payments settle the rest", () => {
  const state = (paidAmount: number, creditedAmount: number) =>
    invoicePaymentState({
      documentType: "invoice",
      status: "sent",
      totalAmount: 1000,
      paidAmount,
      creditedAmount,
    });
  expect(state(0, 400)).toEqual<unknown>({
    status: "due",
    amountMinor: cents(600),
  });
  expect(state(600, 400)).toEqual({ status: "settled" });
  // A credit note covering the whole invoice leaves nothing due, yet records
  // no money received.
  expect(state(0, 1000)).toEqual({ status: "not_payable" });
});
