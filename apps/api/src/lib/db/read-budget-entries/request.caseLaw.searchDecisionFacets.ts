import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "request",
  pages: 41,
  reason:
    "One search's description without its page: the filter scope from the population counts, the serving target and the source registry; the counts themselves are engine aggregations. The widest measured case (an identifier query) reads 37 pages at twice the rejected corpus; the budget keeps a tenth over it.",
} as const satisfies ReadBudget;
