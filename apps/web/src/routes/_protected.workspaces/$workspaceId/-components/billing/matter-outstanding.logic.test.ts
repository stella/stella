import { expect, test } from "bun:test";

import { isOverdue, matterOutstanding } from "./matter-outstanding.logic";

type Invoice = Parameters<typeof matterOutstanding>[0][number];

const invoice = (changes: Partial<Invoice> = {}): Invoice => ({
  currency: "CZK",
  documentType: "invoice",
  matterShare: 10_000,
  outstandingAmount: 10_000,
  status: "sent",
  totalAmount: 10_000,
  ...changes,
});

test("issued invoices add up within a currency and never across two", () => {
  expect(
    matterOutstanding(
      [
        invoice(),
        invoice({ status: "finalized", outstandingAmount: 4000 }),
        invoice({ currency: "EUR", outstandingAmount: 2500 }),
        invoice({ documentType: "advance", outstandingAmount: 500 }),
      ],
      { complete: true },
    ),
  ).toEqual({
    type: "known",
    amounts: [
      { currency: "CZK", amount: 14_500 },
      { currency: "EUR", amount: 2500 },
    ],
  });
});

test("drafts, void and settled invoices and credit notes are not owed", () => {
  expect(
    matterOutstanding(
      [
        invoice({ status: "draft" }),
        invoice({ status: "void" }),
        invoice({ status: "paid", outstandingAmount: 0 }),
        invoice({ documentType: "credit_note" }),
      ],
      { complete: true },
    ),
  ).toEqual({ type: "known", amounts: [] });
});

test("an open invoice over several matters leaves the amount unknown", () => {
  const shared = invoice({ matterShare: 6000 });
  expect(matterOutstanding([invoice(), shared], { complete: true })).toEqual({
    type: "unknown",
  });
  expect(
    matterOutstanding([invoice(), { ...shared, outstandingAmount: 0 }], {
      complete: true,
    }),
  ).toEqual({ type: "known", amounts: [{ currency: "CZK", amount: 10_000 }] });
});

test("invoices still to be loaded leave the amount unknown", () => {
  expect(matterOutstanding([invoice()], { complete: false })).toEqual({
    type: "unknown",
  });
});

test("an invoice is overdue from the day after it was due, while it is owed", () => {
  const due = { ...invoice(), dueDate: "2026-12-10" };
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
