import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "request",
  pages: 64,
  reason:
    "One page of a country's decision listing: the filter scope, then one walk of the published (country, date) index that stops at the page. A bounded 20-decision page reads 15 pages on the request work fixture; every case whose walk passes a withheld source's rows is listed in the request work allowances instead of widening this number.",
} as const satisfies ReadBudget;
