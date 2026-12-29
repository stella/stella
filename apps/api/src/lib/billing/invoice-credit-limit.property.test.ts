import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  calculateDocumentTotals,
  type InvoiceLineInput,
} from "@stll/invoicing";
import { cents } from "@stll/money";
import { assertProperty } from "@stll/property-testing";

import {
  creditTotalFits,
  largestFittingNet,
} from "@/api/lib/billing/invoice-credit-limit.logic";

const lineArb: fc.Arbitrary<InvoiceLineInput> = fc.record({
  description: fc.constant("Legal services"),
  netAmountMinor: fc.integer({ min: 1, max: 100_000 }).map((net) => cents(net)),
  vatTreatment: fc.constantFrom("domestic_vat", "reverse_charge"),
  vatRateBps: fc.constantFrom(0, 500, 1900, 2100, 2550),
});

const totalOf = (lines: readonly InvoiceLineInput[]) => {
  const calculated = calculateDocumentTotals({
    documentType: "credit_note",
    lines,
    advanceDeductions: [],
  });
  return calculated.isErr()
    ? panic("The generated lines are invalid")
    : Math.abs(calculated.value.totals.grossAmountMinor);
};

const noteArb = fc
  .array(lineArb, { minLength: 1, maxLength: 5 })
  .chain((lines) =>
    fc.record({
      lines: fc.constant(lines),
      index: fc.nat({ max: lines.length - 1 }),
    }),
  );

describe("the largest amount another credit can have", () => {
  test("credit limit: the named net amount fits and one unit more does not", async () => {
    await assertProperty(
      "credit limit: the named net amount fits and one unit more does not",
      fc.property(
        noteArb,
        fc.array(lineArb, { maxLength: 4 }),
        fc.nat({ max: 1000 }),
        ({ lines, index }, earlier, share) => {
          const otherCredits = totalOf(earlier);
          // From nothing left up to a unit short of the whole note.
          const left = Math.floor(((totalOf(lines) - 1) * share) / 1000);
          const capacity = {
            originalTotal: otherCredits + left,
            otherCredits: BigInt(otherCredits),
          };
          const fitsWith = (net: number) =>
            creditTotalFits(
              capacity,
              totalOf(
                lines.map((line, at) =>
                  at === index ? { ...line, netAmountMinor: cents(net) } : line,
                ),
              ),
            );
          const named = largestFittingNet(capacity, { lines, index });

          expect(named).toBeLessThan(
            lines[index]?.netAmountMinor ?? panic("No such line"),
          );
          expect(fitsWith(named + 1)).toBe(false);
          // Zero also stands for a note that is over without this line.
          expect(named === 0 || fitsWith(named)).toBe(true);
        },
      ),
    );
  });

  test("300.00 and 50.50 of 500.00 with 19 % VAT leave 149.49", () => {
    const line = {
      description: "Legal services",
      netAmountMinor: cents(14_950),
      vatRateBps: 1900,
      vatTreatment: "domestic_vat",
    } as const;
    expect(
      largestFittingNet(
        { originalTotal: 59_500, otherCredits: 41_710n },
        { lines: [line], index: 0 },
      ),
    ).toBe(14_949);
  });
});
