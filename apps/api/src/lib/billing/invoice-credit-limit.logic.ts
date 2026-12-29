import { panic } from "better-result";

import { calculateDocumentTotals } from "@stll/invoicing";
import type { InvoiceLineInput } from "@stll/invoicing";
import { cents } from "@stll/money";

type CreditCapacity = {
  /** Total of the original, VAT included. */
  originalTotal: number;
  /** Totals of its other credit notes that are not voided. */
  otherCredits: bigint;
};

/** Whether a credit note of this total fits beside the original's others. */
export const creditTotalFits = (
  { originalTotal, otherCredits }: CreditCapacity,
  noteTotal: number,
): boolean =>
  otherCredits + BigInt(Math.abs(noteTotal)) <= BigInt(originalTotal);

export type CreditedLines = {
  lines: readonly InvoiceLineInput[];
  /** The line whose amount may still move; the others stay as they are. */
  index: number;
};

/**
 * The largest net amount, up to its present one, that line `index` can have
 * for the note to fit; 0 when none fits. VAT is rounded on each line, so the
 * amount is searched for with the check itself. A larger net never lowers the
 * total, which makes the search exact.
 */
export const largestFittingNet = (
  capacity: CreditCapacity,
  { lines, index }: CreditedLines,
): number => {
  const line = lines[index] ?? panic("The note has no such line");
  const fits = (netAmount: number) => {
    const calculated = calculateDocumentTotals({
      documentType: "credit_note",
      lines: lines.with(index, {
        description: line.description,
        netAmountMinor: cents(netAmount),
        vatRateBps: line.vatRateBps,
        vatTreatment: line.vatTreatment,
      }),
      advanceDeductions: [],
    });
    return calculated.isErr()
      ? panic("A credit note's stored lines are invalid", calculated.error)
      : creditTotalFits(capacity, calculated.value.totals.grossAmountMinor);
  };
  let fitting = 0;
  let refused = line.netAmountMinor + 1;
  while (refused - fitting > 1) {
    const middle = Math.floor((fitting + refused) / 2);
    if (fits(middle)) {
      fitting = middle;
    } else {
      refused = middle;
    }
  }
  return fitting;
};
