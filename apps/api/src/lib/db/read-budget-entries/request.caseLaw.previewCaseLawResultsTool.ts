import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "request",
  pages: 640,
  reason:
    "Five groups of twenty distinct decisions allow six pages per summary for the primary-key path, heap and publishing source, plus forty pages for shared policy and catalog reads.",
} as const satisfies ReadBudget;
