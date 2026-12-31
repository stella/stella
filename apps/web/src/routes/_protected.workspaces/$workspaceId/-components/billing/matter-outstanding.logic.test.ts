import { expect, test } from "bun:test";

import { cents } from "@stll/money";

import { isOverdue, matterOutstanding } from "./matter-outstanding.logic";

type Invoice = Parameters<typeof matterOutstanding>[0][number];

const today = "2026-12-10";
const invoice = (changes: Partial<Invoice> = {}): Invoice => ({
  id: "invoice-1",
  dueDate: today,
  currency: "CZK",
  documentType: "invoice",
  matterShare: 10_000,
  outstandingAmount: 10_000,
  paidAmount: 0,
  settlement: { kind: "open" },
  status: "sent",
  totalAmount: 10_000,
  ...changes,
});

test("issued invoices add up within a currency and never across two", () => {
  const advance = invoice({
    id: "invoice-4",
    dueDate: null,
    documentType: "advance",
    outstandingAmount: 500,
  });
  const overdue = [
    invoice({
      id: "invoice-2",
      dueDate: "2026-12-09",
      status: "finalized",
      outstandingAmount: 4000,
    }),
    invoice({
      id: "invoice-3",
      dueDate: "2026-12-08",
      currency: "EUR",
      outstandingAmount: 2500,
    }),
  ];
  expect(
    matterOutstanding([invoice(), ...overdue, advance], {
      complete: true,
      today,
    }),
  ).toEqual({
    type: "known",
    refunds: [],
    amounts: [
      { currency: "CZK", amountCents: cents(14_500) },
      { currency: "EUR", amountCents: cents(2500) },
    ],
    dueToday: {
      items: [invoice()],
      amounts: [{ currency: "CZK", amountCents: cents(10_000) }],
    },
    dueLater: { items: [], amounts: [] },
    withoutDueDate: {
      items: [advance],
      amounts: [{ currency: "CZK", amountCents: cents(500) }],
    },
    overdueCount: 2,
    bands: [
      {
        key: "through30",
        items: overdue,
        amounts: [
          { currency: "CZK", amountCents: cents(4000) },
          { currency: "EUR", amountCents: cents(2500) },
        ],
      },
    ],
    overdueAmounts: [
      { currency: "CZK", amountCents: cents(4000) },
      { currency: "EUR", amountCents: cents(2500) },
    ],
  });
});

test("drafts, void and settled invoices and credit notes are not owed", () => {
  expect(
    matterOutstanding(
      [
        invoice({ status: "draft", dueDate: "2026-12-09" }),
        invoice({ id: "invoice-2", status: "void", dueDate: "2026-12-09" }),
        invoice({ id: "invoice-3", status: "paid", outstandingAmount: 0 }),
        invoice({
          id: "invoice-4",
          documentType: "credit_note",
          dueDate: "2026-12-09",
        }),
      ],
      { complete: true, today },
    ),
  ).toEqual({
    type: "known",
    refunds: [],
    amounts: [],
    dueToday: { items: [], amounts: [] },
    dueLater: { items: [], amounts: [] },
    withoutDueDate: { items: [], amounts: [] },
    overdueCount: 0,
    overdueAmounts: [],
    bands: [],
  });
});

test("an open invoice over several matters leaves the amount unknown", () => {
  const shared = invoice({
    id: "shared",
    matterShare: 6000,
    dueDate: "2026-12-08",
  });
  expect(
    matterOutstanding([invoice(), shared], { complete: true, today }),
  ).toEqual({
    type: "unknown",
  });
  expect(
    matterOutstanding([invoice(), { ...shared, outstandingAmount: 0 }], {
      complete: true,
      today,
    }),
  ).toEqual({
    type: "known",
    refunds: [],
    amounts: [{ currency: "CZK", amountCents: cents(10_000) }],
    dueToday: {
      items: [invoice()],
      amounts: [{ currency: "CZK", amountCents: cents(10_000) }],
    },
    dueLater: { items: [], amounts: [] },
    withoutDueDate: { items: [], amounts: [] },
    overdueCount: 0,
    overdueAmounts: [],
    bands: [],
  });
});

test("invoices still to be loaded leave the amount unknown", () => {
  expect(matterOutstanding([invoice()], { complete: false, today })).toEqual({
    type: "unknown",
  });
});

test("an invoice is overdue from the day after it was due, while it is owed", () => {
  const due = { ...invoice(), dueDate: "2026-12-10" };
  expect(isOverdue(due, null)).toBe(false);
  expect(isOverdue(due, "2026-12-10")).toBe(false);
  expect(isOverdue(due, "2026-12-11")).toBe(true);
  for (const settled of [
    { ...due, dueDate: null },
    { ...due, outstandingAmount: 0 },
    { ...due, status: "draft" as const },
    { ...due, status: "void" as const },
    { ...due, documentType: "credit_note" as const },
  ]) {
    expect(isOverdue(settled, "2026-12-11")).toBe(false);
  }
});

test("overlapping pages, invalid dates and unsafe balances cannot produce matter totals", () => {
  const high = invoice({
    id: "large",
    matterShare: Number.MAX_SAFE_INTEGER,
    totalAmount: Number.MAX_SAFE_INTEGER,
    outstandingAmount: Number.MAX_SAFE_INTEGER,
  });
  for (const invoices of [
    [invoice(), invoice()],
    [high, invoice()],
    [invoice({ dueDate: "2026-02-29" })],
  ]) {
    expect(matterOutstanding(invoices, { complete: true, today })).toEqual({
      type: "unknown",
    });
  }
});

test("an original contributes its remaining excess once, separately from any open amount", () => {
  const original = invoice({
    id: "original",
    status: "paid",
    paidAmount: 10_000,
    outstandingAmount: 0,
    settlement: { kind: "overpaid", refundAmount: 1500 },
  });
  const note = invoice({
    id: "credit",
    documentType: "credit_note",
    totalAmount: -4000,
    matterShare: -4000,
    paidAmount: 2500,
    outstandingAmount: 1500,
  });
  expect(
    matterOutstanding([original, note, invoice()], { complete: true, today }),
  ).toMatchObject({
    type: "known",
    amounts: [{ currency: "CZK", amountCents: cents(10_000) }],
    dueToday: {
      items: [invoice()],
      amounts: [{ currency: "CZK", amountCents: cents(10_000) }],
    },
    refunds: [{ currency: "CZK", amountCents: cents(1500) }],
  });
  for (const invalid of [
    [original, original],
    [{ ...original, matterShare: 2500 }],
    [{ ...original, paidAmount: 1400 }],
    [{ ...original, paidAmount: 12_000 }],
    [{ ...original, outstandingAmount: 100 }],
  ]) {
    expect(matterOutstanding(invalid, { complete: true, today })).toEqual({
      type: "unknown",
    });
  }
});
