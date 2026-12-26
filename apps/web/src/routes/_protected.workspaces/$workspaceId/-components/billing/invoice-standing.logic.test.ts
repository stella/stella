import { describe, expect, test } from "bun:test";

import { leadingAmount, nextInvoiceStep } from "./invoice-standing.logic";

const SENT = {
  documentType: "invoice",
  outstandingAmount: 100,
  refundLimit: null,
  settlement: { kind: "open" },
  status: "sent",
  totalAmount: 100,
} as const;

describe("the amount an invoice leads with", () => {
  test("is what is due, with the total once part of it is covered", () => {
    expect(leadingAmount(SENT)).toEqual({
      type: "due",
      amount: 100,
      total: null,
    });
    expect(leadingAmount({ ...SENT, outstandingAmount: 40 })).toEqual({
      type: "due",
      amount: 40,
      total: 100,
    });
  });

  test("is the total while a draft, once paid and once credited", () => {
    const total = { type: "total", amount: 100 } as const;
    expect(leadingAmount({ ...SENT, status: "draft" })).toEqual(total);
    expect(
      leadingAmount({
        ...SENT,
        outstandingAmount: 0,
        settlement: { kind: "paid" },
        status: "paid",
      }),
    ).toEqual(total);
    expect(
      leadingAmount({
        ...SENT,
        outstandingAmount: 0,
        settlement: { kind: "credited" },
      }),
    ).toEqual(total);
  });

  test("is what goes back to the client on a credit note or an overpayment", () => {
    const creditNote = {
      ...SENT,
      documentType: "credit_note",
      totalAmount: -100,
    } as const;
    expect(leadingAmount({ ...creditNote, refundLimit: 60 })).toEqual({
      type: "refund",
      amount: 60,
    });
    expect(leadingAmount({ ...creditNote, refundLimit: 0 })).toEqual({
      type: "total",
      amount: -100,
    });
    expect(
      leadingAmount({
        ...SENT,
        outstandingAmount: 0,
        settlement: { kind: "overpaid", refundAmount: 30 },
        status: "paid",
      }),
    ).toEqual({ type: "refund", amount: 30 });
  });
});

describe("the step an invoice waits for", () => {
  const may = { canUpdate: true, canSend: true };
  test("follows its status", () => {
    const step = (invoice: Parameters<typeof nextInvoiceStep>[0]["invoice"]) =>
      nextInvoiceStep({ ...may, invoice });
    expect(step({ ...SENT, status: "draft" })).toBe("finalize");
    expect(step({ ...SENT, status: "finalized" })).toBe("send");
    expect(step(SENT)).toBe("record_payment");
    expect(step({ ...SENT, outstandingAmount: 0 })).toBeNull();
    expect(
      step({ ...SENT, documentType: "credit_note", refundLimit: 10 }),
    ).toBe("record_refund");
    expect(step({ ...SENT, status: "paid" })).toBeNull();
    expect(step({ ...SENT, status: "void" })).toBeNull();
  });

  test("is marking as sent where stella cannot email", () => {
    expect(
      nextInvoiceStep({
        canUpdate: true,
        canSend: false,
        invoice: { ...SENT, status: "finalized" },
      }),
    ).toBe("mark_sent");
  });

  test("is nothing for someone who may not change the invoice", () => {
    expect(
      nextInvoiceStep({ ...may, canUpdate: false, invoice: SENT }),
    ).toBeNull();
  });
});
