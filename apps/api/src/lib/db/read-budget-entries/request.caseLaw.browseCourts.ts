import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "request",
  pages: 32,
  reason:
    "One keyset page of a country's courts from the folded population counts, under the source policy: 8 pages on the request work fixture, independent of the corpus.",
} as const satisfies ReadBudget;
