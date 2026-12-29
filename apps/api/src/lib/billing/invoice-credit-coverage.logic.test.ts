import { describe, expect, test } from "bun:test";

import { creditCoverage } from "@/api/lib/billing/invoice-credit-coverage.logic";

// 200.00 with 19 % VAT.
const ORIGINAL = { netAmount: 20_000, totalAmount: 23_800 };

describe("credit notes take back an original", () => {
  test.each([
    ["to the cent", 20_000, 23_800, 1, "covered"],
    ["with VAT rounded down once for a line", 20_000, 23_799, 1, "covered"],
    ["with a cent more missing than its line rounds", 20_000, 23_798, 1, "vat"],
    ["without VAT, a cent short", 20_000, 23_799, 0, "vat"],
    ["without VAT", 20_000, 20_000, 0, "vat"],
    ["with VAT rounded up to the whole total", 19_999, 23_800, 3, "covered"],
    [
      "up to the total, the net short beyond rounding",
      19_996,
      23_800,
      3,
      "vat",
    ],
    ["with net and total short by the rounding", 19_999, 23_799, 1, "covered"],
    ["with net and total a cent past the rounding", 19_998, 23_798, 1, "rest"],
    ["with only the net past the rounding", 19_998, 23_799, 1, "rest"],
    ["with only the total past the rounding", 19_999, 23_798, 1, "rest"],
    ["without VAT lines, a cent of both left", 19_999, 23_799, 0, "rest"],
    ["with the net beyond by the rounding", 20_001, 23_800, 1, "covered"],
    ["with the net beyond past the rounding", 20_002, 23_800, 1, "vat"],
    ["with net in place of its VAT", 23_800, 23_800, 0, "vat"],
    ["in part", 10_000, 11_900, 1, "rest"],
    ["in part, with more VAT than it states", 10_000, 15_000, 1, "vat"],
  ] as const)(
    "%s: net %d, total %d, %d lines with VAT is %s",
    (_, net, total, vatLines, expected) => {
      expect(creditCoverage(ORIGINAL, { net, total, vatLines })).toBe(expected);
    },
  );

  test.each([
    [23_799, "covered"],
    [23_798, "rest"],
  ] as const)(
    "an original without a stored net counts by its total: %d is %s",
    (total, expected) => {
      expect(
        creditCoverage(
          { netAmount: null, totalAmount: 23_800 },
          { net: 20_000, total, vatLines: 1 },
        ),
      ).toBe(expected);
    },
  );
});
