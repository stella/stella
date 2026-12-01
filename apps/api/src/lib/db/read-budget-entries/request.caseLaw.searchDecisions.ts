import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "request",
  pages: 440,
  reason:
    "One first page of a decision search: the filter scope from the population counts, the serving target, the source registry, the 32-candidate engine page and the page rows with their identifiers. The widest measured case (docket registers) reads 398 pages on the request work fixture; the budget keeps a tenth over it, and no case may read more pages at twice the rejected corpus.",
} as const satisfies ReadBudget;
