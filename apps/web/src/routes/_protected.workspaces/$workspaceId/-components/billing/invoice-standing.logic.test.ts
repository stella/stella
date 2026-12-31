import { describe, expect, test } from "bun:test";

import {
  canTakeInvoiceBack,
  leadingAmount,
  nextInvoiceStep,
} from "./invoice-standing.logic";

const SENT = {
  documentType: "invoice",
  outstandingAmount: 100,
  refundLimit: null,
  replacementIssue: null,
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

  test.each([
    ["ready", "finalize"],
    ["issue_credit_note", null],
    ["credit_the_rest", null],
    ["correct_the_vat", null],
    ["vat_is_final", null],
  ] as const)("of a replacement that is %s is %p", (type, expected) => {
    expect(
      nextInvoiceStep({
        ...may,
        invoice: { ...SENT, status: "draft", replacementIssue: { type } },
      }),
    ).toBe(expected);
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

describe("whether an issued invoice can be taken back", () => {
  const FREE = {
    status: "finalized",
    payments: [],
    creditNotes: { type: "complete", rows: [] },
    deductedBy: { type: "complete", rows: [] },
    creditNoteFinal: false,
    creditNoteReplacement: null,
  } as const;
  const linked = (status: "draft" | "finalized" | "void") =>
    ({ type: "complete", rows: [{ status }] }) as const;

  test.each([
    ["with nothing linked", FREE, true],
    ["as a draft", { ...FREE, status: "draft" }, false],
    ["once void", { ...FREE, status: "void" }, false],
    ["a payment", { ...FREE, payments: [{ voidedAt: null }] }, false],
    [
      "a voided payment",
      { ...FREE, payments: [{ voidedAt: "2026-01-17T10:00:00.000Z" }] },
      true,
    ],
    ["a credit note", { ...FREE, creditNotes: linked("finalized") }, false],
    ["a draft credit note", { ...FREE, creditNotes: linked("draft") }, false],
    ["a void credit note", { ...FREE, creditNotes: linked("void") }, true],
    [
      "an invoice deducting it",
      { ...FREE, deductedBy: linked("draft") },
      false,
    ],
    ["a void one deducting it", { ...FREE, deductedBy: linked("void") }, true],
    ["work it made billable again", { ...FREE, creditNoteFinal: true }, false],
    [
      "a replacement waiting for this credit",
      { ...FREE, creditNoteReplacement: { type: "waiting" } },
      true,
    ],
    [
      "a replacement issued on this credit",
      { ...FREE, creditNoteReplacement: { type: "issued" } },
      false,
    ],
    // Too many to list: the server decides.
    [
      "more credit notes than are listed",
      { ...FREE, creditNotes: { type: "overflow" } },
      true,
    ],
  ] as const)("%s", (_name, invoice, possible) => {
    expect(canTakeInvoiceBack(invoice)).toBe(possible);
  });
});
