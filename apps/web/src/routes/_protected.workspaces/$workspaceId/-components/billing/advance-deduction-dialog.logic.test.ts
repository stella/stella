import { describe, expect, test } from "bun:test";

import { cents, localeInputText } from "@stll/money";

import {
  advanceBalance,
  type AdvanceDeductionChoice,
  advanceDeductionsOf,
  deductChoiceFor,
  deductionChoicesChanged,
  initialDeductionChoices,
} from "./advance-deduction-dialog.logic";

const typed = (value: string) => localeInputText({ value, tagName: "INPUT" });

const advanceA = { id: "advance-a", deductibleAmount: 121_000 };
const advances = [advanceA, { id: "advance-b", deductibleAmount: 60_500 }];
const deductions = (choices: [string, AdvanceDeductionChoice][]) =>
  advanceDeductionsOf({
    advances,
    choices: new Map(choices),
    currency: "CZK",
    locale: "cs",
  });

describe("advance deduction choices", () => {
  test("a deducted advance opens with its amount and the others left out", () => {
    const initial = initialDeductionChoices({
      advances,
      current: [{ advanceInvoiceId: "advance-b", amount: 30_000 }],
      currency: "CZK",
      locale: "cs",
    });
    expect(initial.get("advance-a")).toEqual({ type: "skip" });
    expect(
      advanceDeductionsOf({
        advances,
        choices: initial,
        currency: "CZK",
        locale: "cs",
      }),
    ).toEqual({
      type: "ok",
      deductions: [{ advanceInvoiceId: "advance-b", amount: 30_000 }],
    });
    expect(deductionChoicesChanged(initial, initial)).toBe(false);
    const chosen = new Map(initial).set(
      "advance-a",
      deductChoiceFor({ advance: advanceA, currency: "CZK", locale: "cs" }),
    );
    expect(deductionChoicesChanged(initial, chosen)).toBe(true);
  });

  test("choosing an advance offers what it has left, read back to the cent", () => {
    const choice = deductChoiceFor({
      advance: { id: "advance-a", deductibleAmount: 121_050 },
      currency: "CZK",
      locale: "cs",
    });
    expect(
      advanceDeductionsOf({
        advances: [{ id: "advance-a", deductibleAmount: 121_050 }],
        choices: new Map([["advance-a", choice]]),
        currency: "CZK",
        locale: "cs",
      }),
    ).toEqual({
      type: "ok",
      deductions: [{ advanceInvoiceId: "advance-a", amount: 121_050 }],
    });
  });

  test("leaving every advance out removes the deductions", () => {
    expect(deductions([["advance-a", { type: "skip" }]])).toEqual({
      type: "ok",
      deductions: [],
    });
  });

  test("an amount above what is left, at zero, or unreadable is named for its advance", () => {
    expect(
      deductions([["advance-b", { type: "deduct", input: typed("605,01") }]]),
    ).toEqual({
      type: "invalid",
      advanceInvoiceId: "advance-b",
      problem: "more_than_deductible",
    });
    expect(
      deductions([["advance-a", { type: "deduct", input: typed("0") }]]),
    ).toEqual({
      type: "invalid",
      advanceInvoiceId: "advance-a",
      problem: "not_positive",
    });
    expect(
      deductions([["advance-a", { type: "deduct", input: typed("12,3,4") }]]),
    ).toEqual({
      type: "invalid",
      advanceInvoiceId: "advance-a",
      problem: "invalid_format",
    });
  });

  test("an amount is read in the invoice currency's major units and locale", () => {
    expect(
      deductions([["advance-b", { type: "deduct", input: typed("605,00") }]]),
    ).toEqual({
      type: "ok",
      deductions: [{ advanceInvoiceId: "advance-b", amount: 60_500 }],
    });
  });
});

test("replacing advances restores the grouped gross once and clearing restores it all", () => {
  const prior = [
    { advanceInvoiceId: "a", amount: 126 },
    { advanceInvoiceId: "b", amount: 200 },
  ];
  const draft = {
    totalAmount: 500,
    totals: { grossAmountMinor: 500 },
    advanceDeductions: prior,
  };
  expect(advanceBalance(draft, prior)).toEqual({
    kind: "remaining",
    amount: cents(500),
  });
  expect(advanceBalance(draft, [])).toEqual({
    kind: "remaining",
    amount: cents(826),
  });
  expect(
    advanceBalance(draft, [{ advanceInvoiceId: "a", amount: 826 }]),
  ).toEqual({ kind: "remaining", amount: cents(0) });
  expect(
    advanceBalance(draft, [
      { advanceInvoiceId: "a", amount: 500 },
      { advanceInvoiceId: "b", amount: 327 },
    ]),
  ).toEqual({ kind: "excess", amount: cents(1) });
  expect(advanceBalance({ ...draft, totalAmount: 501 }, prior)).toBeNull();
  expect(
    advanceBalance({ ...draft, advanceDeductions: [...prior, ...prior] }, []),
  ).toBeNull();
});
