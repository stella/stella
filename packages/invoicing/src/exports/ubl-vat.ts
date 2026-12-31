import { panic } from "better-result";

import type { VatTreatment } from "../types";

/** UNCL 5305 VAT category of a line. */
export const vatCategoryOf = (
  vatTreatment: VatTreatment,
  vatRateBps: number,
): "S" | "Z" | "E" | "AE" | "O" => {
  switch (vatTreatment) {
    case "domestic_vat":
      return vatRateBps > 0 ? "S" : "Z";
    case "exempt":
      return "E";
    case "reverse_charge":
      return "AE";
    // A service whose place of supply is outside the EU.
    case "outside_scope":
      return "O";
    case "not_vat_payer":
      return "O";
    default: {
      vatTreatment satisfies never;
      return panic("Unknown VAT treatment");
    }
  }
};

export const outsideVat = (line: {
  vatTreatment: VatTreatment;
  vatRateBps: number;
}) => vatCategoryOf(line.vatTreatment, line.vatRateBps) === "O";
