import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "scheduled-job",
  reads: { pages: 100 },
  writes: {
    pagesPerWrittenRow: 40,
    ceilingPagesPerRun: 3000,
    reason:
      "A run is ended or deleted by key, without an audit event; forty pages per written row cover the heap and the table's indexes. The 75 due runs measured 20 pages per row beside 1,000 ended ones and 21 beside 10,000.",
  },
  reason:
    "The sweep reads queued, running and ended runs through a partial index each, oldest first and bounded, so ended runs inside their retention stay outside the range: 25 due runs of each kind read 16 pages beside 1,000 ended ones and 17 beside 10,000. A hundred pages leave room for production-height indexes.",
} as const satisfies ReadBudget;
