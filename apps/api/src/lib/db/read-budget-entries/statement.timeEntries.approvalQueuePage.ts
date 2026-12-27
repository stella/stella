import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "statement",
  pages: 930,
  reason:
    "An owner's first page of the approval queue: 844 pages with 1,000 submitted entries over 300 matters and 10 named approvers, the same beside 10,000 and 20,000 approved entries.",
} as const satisfies ReadBudget;
