import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "statement",
  pages: 800,
  reason:
    "The citations printed beside one common name: an index-only walk of the name's rows up to the fiftieth citation, then per citation one seek in the name index, one document by primary key and its source (527 pages measured beside 20,000 rows of one name, with 50% headroom).",
} as const satisfies ReadBudget;
