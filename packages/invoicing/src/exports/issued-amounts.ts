import { cents } from "@stll/money";

import type { VatBreakdownLine } from "../types";
import { effectiveVatRateBps, type InvoiceExportRecord } from "./record";

const empty = () => ({
  netAmountMinor: cents(0),
  vatAmountMinor: cents(0),
  grossAmountMinor: cents(0),
});

// Issued lines and advances carry their own rounding, including signed credits.
const add = (total: ReturnType<typeof empty>, part: VatBreakdownLine) => {
  total.netAmountMinor = cents(total.netAmountMinor + part.netAmountMinor);
  total.vatAmountMinor = cents(total.vatAmountMinor + part.vatAmountMinor);
  total.grossAmountMinor = cents(
    total.grossAmountMinor + part.grossAmountMinor,
  );
};

// Currency belongs to the document. Callers select rows of one invoice.
export const issuedAmounts = (
  record: InvoiceExportRecord,
  source: "lines" | "advanceDeductions",
) => {
  const total = empty();
  for (const part of record[source]) {
    add(total, part);
  }
  return total;
};

const emptyBand = () => ({ full: empty(), claimed: empty() });

export const issuedAmountsByRate = (record: InvoiceExportRecord) => {
  const totals = emptyBand();
  const deposits = empty();
  const bands = new Map<number, typeof totals>();
  const include = (part: VatBreakdownLine, column: keyof typeof totals) => {
    const rate = effectiveVatRateBps(part);
    const band = bands.get(rate) ?? emptyBand();
    add(band[column], part);
    add(totals[column], part);
    bands.set(rate, band);
  };
  for (const line of record.lines) {
    include(line, "full");
  }
  // A domestic VAT advance already claimed its tax at payment (CZ § 37a
  // odst. 1 zákona č. 235/2004 Sb.). A plain deposit reduces only the payable.
  for (const part of record.advanceDeductions) {
    if (part.vatTreatment === "domestic_vat") {
      include(part, "claimed");
    } else {
      add(deposits, part);
    }
  }
  return { ...totals, bands, paidDepositsMinor: deposits.grossAmountMinor };
};
