import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "statement",
  pages: 6600,
  reason:
    "Rehydrates one page of 300 candidate ids: per candidate, the document by primary key twice (eligibility and the id-only join), one projection-state lookup, one revision lookup and one sibling probe, each about four to five pages deep on a production-sized index (22 pages per candidate).",
  overBudget: {
    reason:
      "Eligibility and the applied revision each look up the same projection state, and the recurrence check looks it up again for a Work with one stored version.",
  },
} as const satisfies ReadBudget;
