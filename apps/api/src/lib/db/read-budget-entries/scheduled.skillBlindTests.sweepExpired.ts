import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "scheduled-job",
  reads: { pages: 400 },
  writes: {
    pagesPerWrittenRow: 40,
    ceilingPagesPerRun: 8000,
    reason:
      "A batch deletes at most 50 expired tests by key; forty pages per deleted row cover the heap, the TOAST chunks of its sealed texts and the entries of its indexes.",
  },
  reason:
    "Each batch takes at most 50 expired tests through the expiry index, reading keys only, then the hold fences of their organizations. Tests inside their retention stay outside the index range, so the measured 25-test batch reads the same pages beside 1,000 and 10,000 of them.",
} as const satisfies ReadBudget;
