import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "statement",
  pages: 2450,
  reason:
    "An owner's count of the approval queue: 2,228 pages with 1,000 submitted entries over 300 matters and 10 named approvers, beside 200 other firms and the same with 10,000 and 20,000 approved entries.",
} as const satisfies ReadBudget;
