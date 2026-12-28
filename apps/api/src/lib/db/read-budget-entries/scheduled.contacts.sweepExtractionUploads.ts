import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "scheduled-job",
  reads: { pages: 200 },
  writes: {
    pagesPerWrittenRow: 30,
    ceilingPagesPerRun: 4000,
    reason:
      "A page deletes at most 50 expired uploads by key; thirty pages per deleted row cover the heap and the entries of the table's three indexes.",
  },
  reason:
    "Each page takes at most 50 expired uploads through the expiry index. Uploads that have not expired stay outside the index range, so the measured 25-upload page reads the same pages beside 1,000 and 10,000 of them.",
} as const satisfies ReadBudget;
