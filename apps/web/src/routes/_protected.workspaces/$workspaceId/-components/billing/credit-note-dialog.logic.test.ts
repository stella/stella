import { describe, expect, test } from "bun:test";

import { localeInputText } from "@stll/money";

import {
  creditLinesOf,
  type LineCreditChoice,
} from "./credit-note-dialog.logic";

const typed = (value: string) => localeInputText({ value, tagName: "INPUT" });

const lines = [
  {
    id: "line-a",
    netAmount: 12_000,
    releasedAt: null,
    creditedById: null,
    unreservedLineNet: null,
  },
  {
    id: "line-b",
    netAmount: 4500,
    releasedAt: null,
    creditedById: null,
    unreservedLineNet: null,
  },
  {
    id: "line-c",
    netAmount: 3000,
    releasedAt: null,
    creditedById: "credit-1",
    unreservedLineNet: 0,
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

  test("a reserved line allows only the remaining amount, never a full release", () => {
    const line = {
      id: "partial",
      netAmount: 1200,
      unreservedLineNet: 370,
      creditedById: null,
      releasedAt: null,
    };
    const prepare = (choice: LineCreditChoice, remaining = 370) =>
      creditLinesOf({
        lines: [{ ...line, unreservedLineNet: remaining }],
        choices: new Map([[line.id, choice]]),
        currency: "CZK",
        locale: "cs",
      });
    expect(prepare({ type: "full" })).toEqual({ type: "empty" });
    expect(prepare({ type: "amount", input: typed("3,71") })).toEqual({
      type: "invalid",
      lineId: line.id,
      problem: "more_than_line",
    });
    const exact = { type: "amount", input: typed("3,70") } as const;
    expect(prepare(exact)).toEqual({
      type: "ok",
      creditLines: [{ type: "amount", lineId: line.id, netAmountMinor: 370 }],
    });
    expect(prepare(exact, 0)).toEqual({ type: "empty" });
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
