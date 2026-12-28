type OriginalTotals = {
  /** Null for an invoice stored before invoices had lines. */
  netAmount: number | null;
  totalAmount: number;
};

export type CreditSum = {
  net: number;
  total: number;
  /** Lines charging VAT, which is rounded on each of them. */
  vatLines: number;
};

/**
 * How far credit notes may miss their original's amount, for each of their
 * lines with VAT: rounding moves the VAT of an original line and of each line
 * crediting it by at most half a smallest unit, and every credited line has a
 * credit line. It is one sum per original, so it also covers a line without VAT.
 */
const VAT_ROUNDING_PER_LINE = 1;

/**
 * - `rest`: something is left that another credit note can credit.
 * - `vat`: the notes state other VAT than the original, so no further note
 *   makes up the difference: the net or the total is used up, less of the
 *   total is left than of the net, or more net is credited than it has.
 */
type CreditCoverage = "covered" | "rest" | "vat";

/** Whether credit notes take back an original in full, its VAT included. */
export const creditCoverage = (
  original: OriginalTotals,
  credit: CreditSum,
): CreditCoverage => {
  const rounding = credit.vatLines * VAT_ROUNDING_PER_LINE;
  const totalLeft = Math.abs(original.totalAmount) - credit.total;
  if (original.netAmount === null) {
    return totalLeft <= rounding ? "covered" : "rest";
  }
  const netLeft = Math.abs(original.netAmount) - credit.net;
  // More net than the original has can only stand in for its VAT.
  if (netLeft < -rounding) {
    return "vat";
  }
  // VAT rounded up uses up the total before the net, so either may be short.
  if (netLeft <= rounding && totalLeft <= rounding) {
    return "covered";
  }
  if (netLeft <= 0 || totalLeft <= 0) {
    return "vat";
  }
  return totalLeft + rounding < netLeft ? "vat" : "rest";
};
