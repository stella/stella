import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "scheduled-job",
  reads: { pages: 500 },
  writes: {
    pagesPerWrittenRow: 60,
    ceilingPagesPerRun: 3000,
    reason:
      "The claim moves each due link's next check by key, and each changed link takes one fenced status update and one audit event; sixty pages per written row cover the heap and indexes of the link and audit tables. The 25-link batch measured 35 pages per row.",
  },
  reason:
    "The claim reads due synced links through the partial due index, then the member's links by key while the member's matter access is held. Links not yet due stay outside the index range, so the measured 25-link batch read 209 pages beside 1,000 synced links and 206 beside 10,000.",
} as const satisfies ReadBudget;
