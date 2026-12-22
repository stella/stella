import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "scheduled-job",
  reads: { pages: 1000 },
  writes: {
    pagesPerWrittenRow: 40,
    ceilingPagesPerRun: 8000,
    reason:
      "Each batch deletes at most 200 expired runs by key; forty pages per deleted row cover the heap, the transcript's TOAST chunks and the entries of its five indexes.",
  },
  reason:
    "Each batch takes at most 200 expired runs through the update-time index, reading their keys only. Runs inside their retention stay outside the index range, so the measured 25-run batch reads the same pages beside 1,000 and 10,000 of them.",
} as const satisfies ReadBudget;
