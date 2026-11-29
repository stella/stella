import { describe, expect, test } from "bun:test";

import { localeInputText } from "@stll/money";

import {
  creditLinesOf,
  type LineCreditChoice,
} from "./credit-note-dialog.logic";

const typed = (value: string) => localeInputText({ value, tagName: "INPUT" });

const lines = [
  { id: "line-a", netAmount: 12_000, releasedAt: null, creditedById: null },
  { id: "line-b", netAmount: 4500, releasedAt: null, creditedById: null },
  {
    id: "line-c",
    netAmount: 3000,
    releasedAt: null,
    creditedById: "credit-1",
  },
];
const credit = (choices: [string, LineCreditChoice][]) =>
  creditLinesOf({
    lines,
    choices: new Map(choices),
    currency: "CZK",
    locale: "cs",
  });

describe("credit note line choices", () => {
  test("every creditable line is credited in full until changed", () => {
    expect(credit([])).toEqual({
      type: "ok",
      creditLines: [
        { type: "full", lineId: "line-a" },
        { type: "full", lineId: "line-b" },
      ],
    });
  });

  test("an amount is read in the invoice currency's major units and locale", () => {
    expect(
      credit([
        ["line-a", { type: "amount", input: typed("25,50") }],
        ["line-b", { type: "none" }],
      ]),
    ).toEqual({
      type: "ok",
      creditLines: [{ type: "amount", lineId: "line-a", netAmountMinor: 2550 }],
    });
  });

  test("an amount above the line, at zero, or unreadable is named for its line", () => {
    expect(
      credit([["line-b", { type: "amount", input: typed("45,01") }]]),
    ).toEqual({
      type: "invalid",
      lineId: "line-b",
      problem: "more_than_line",
    });
    expect(credit([["line-b", { type: "amount", input: typed("0") }]])).toEqual(
      {
        type: "invalid",
        lineId: "line-b",
        problem: "not_positive",
      },
    );
    expect(
      credit([["line-b", { type: "amount", input: typed("abc") }]]),
    ).toEqual({
      type: "invalid",
      lineId: "line-b",
      problem: "invalid_format",
    });
  });

  test("nothing chosen is empty", () => {
    expect(
      credit([
        ["line-a", { type: "none" }],
        ["line-b", { type: "none" }],
      ]),
    ).toEqual({ type: "empty" });
  });
});
