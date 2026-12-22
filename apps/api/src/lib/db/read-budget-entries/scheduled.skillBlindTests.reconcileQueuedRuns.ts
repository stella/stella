import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "scheduled-job",
  reads: { pages: 1000 },
  writes: {
    pagesPerWrittenRow: 40,
    ceilingPagesPerRun: 8000,
    reason:
      "A stuck test is closed by key with one audit event; forty pages per written row cover both heaps and the index entries.",
  },
  reason:
    "The sweep reads active tests only, through the partial index on them, and each stuck one again by key. An organization has at most one active test, and finished tests are outside the index, so the measured 25 stuck tests read the same pages beside 1,000 and 10,000 finished ones.",
} as const satisfies ReadBudget;
