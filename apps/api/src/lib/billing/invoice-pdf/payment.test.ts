import { expect, test } from "bun:test";

import { DEFAULT_INVOICE_LAYOUT } from "@stll/api-contract";
import { INVOICE_PAYMENT_INSTRUCTIONS } from "@stll/api-contract/billing";
import { INVOICE_PDF_LABELS } from "@stll/invoicing";
import {
  invoiceAmountDue,
  invoicePaymentAmounts,
  invoicePaymentState,
} from "@stll/invoicing/payment-amounts";
import { cents } from "@stll/money";

import { assertInvoicePaymentRequest } from "./payment.test-helpers";
import { buildInvoicePaymentPayload } from "./render-helpers";
import { buildInvoiceTemplateData } from "./typst/data";
import { invoiceFixture } from "./typst/fixtures";

const balances = [
  { paidAmount: 0, creditedAmount: 0, due: 756_250 },
  { paidAmount: 300_000, creditedAmount: 0, due: 456_250 },
  { paidAmount: 756_250, creditedAmount: 0, due: 0 },
  // Partially credited: the payment request asks for what the credit leaves.
  { paidAmount: 0, creditedAmount: 256_250, due: 500_000 },
  // Credited in full: nothing is due and no payment is requested.
  { paidAmount: 0, creditedAmount: 756_250, due: 0 },
  // Credited after a partial payment: payment and credit together settle it.
  { paidAmount: 300_000, creditedAmount: 456_250, due: 0 },
  { paidAmount: 300_000, creditedAmount: 200_000, due: 256_250 },
] as const;

for (const { paidAmount, creditedAmount, due } of balances) {
  test(`PDF payment details and QR ask for ${due} after ${paidAmount} paid and ${creditedAmount} credited`, () => {
    const invoice = invoiceFixture(1, DEFAULT_INVOICE_LAYOUT);
    const balance = {
      totalAmount: invoice.totals.grossAmountMinor,
      paidAmount,
      creditedAmount,
      status: "sent",
    } as const;
    const amountDue = invoiceAmountDue(balance);
    // The read projection and the client-facing amount are one computation.
    expect<number>(amountDue).toBe(
      invoicePaymentAmounts(balance).outstandingAmount,
    );
    expect<number>(amountDue).toBe(due);
    assertInvoicePaymentRequest({
      invoice: {
        ...invoice,
        settlement: invoicePaymentState({
          ...balance,
          documentType: "invoice",
        }),
      },
      grossAmountMinor: 756_250,
      outstandingAmount: due,
    });
  });
}

test.each(INVOICE_PAYMENT_INSTRUCTIONS)(
  "a %s request changes neither the seller nor the balance",
  (paymentInstruction) => {
    const fixture = invoiceFixture(1, DEFAULT_INVOICE_LAYOUT);
    Object.freeze(fixture.seller);
    const labels = INVOICE_PDF_LABELS.cs;
    for (const { paidAmount, creditedAmount } of balances) {
      const settlement = invoicePaymentState({
        totalAmount: 756_250,
        paidAmount,
        creditedAmount,
        status: "finalized",
        documentType: "invoice",
      });
      const standard = { ...fixture, settlement };
      const selected = {
        ...standard,
        invoice: { ...fixture.invoice, paymentInstruction },
      };
      const before = buildInvoiceTemplateData(standard).unwrap().payment;
      const after = buildInvoiceTemplateData(selected).unwrap().payment;
      expect(buildInvoicePaymentPayload(selected)).toBeNull();
      if (before?.status === "due") {
        expect(before.qr).not.toBeNull();
        expect(after).toEqual({
          status: "due",
          amountDue: before.amountDue,
          dueDate: before.dueDate,
          accountNumber: null,
          details: [
            {
              kind: "prose",
              label: labels.paymentMethod,
              value: labels[paymentInstruction],
            },
          ],
          qr: null,
        });
      } else if (before?.status === "settled") {
        expect(after).toEqual({
          status: "settled",
          statement: labels.paid,
          variableSymbol: null,
        });
      } else {
        expect(after).toEqual({ status: "not_payable" });
      }
    }
    expect(fixture.seller).toMatchObject({
      iban: "CZ33 0100 0000 0000 0297 0297",
      bic: "KOMBCZPP",
      accountNumber: "2970297/0100",
    });
  },
);

test("an unpaid credit note with a seller account requests no payment", () => {
  const fixture = invoiceFixture(1, DEFAULT_INVOICE_LAYOUT);
  const balance = {
    totalAmount: cents(-756_250),
    paidAmount: 0,
    creditedAmount: 0,
    status: "finalized",
  } as const;
  // The balance of an unpaid credit note is positive; the document type alone
  // must keep its payment block and QR code out.
  expect(invoiceAmountDue(balance)).toBeGreaterThan(0);
  const credit = {
    ...fixture,
    originalNumber: "2026-ORIGINAL",
    invoice: {
      ...fixture.invoice,
      documentType: "credit_note" as const,
      invoiceNumber: "2026-CREDIT",
    },
    totals: { ...fixture.totals, grossAmountMinor: cents(-756_250) },
    settlement: invoicePaymentState({
      ...balance,
      documentType: "credit_note",
    }),
  };
  expect(credit.seller.iban).toBeTruthy();
  expect(buildInvoiceTemplateData(credit).unwrap().payment).toEqual({
    status: "not_payable",
  });
  expect(buildInvoicePaymentPayload(credit)).toBeNull();
});
