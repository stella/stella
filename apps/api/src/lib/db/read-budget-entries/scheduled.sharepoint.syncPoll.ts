import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "scheduled-job",
  reads: { pages: 1000 },
  writes: {
    pagesPerWrittenRow: 60,
    ceilingPagesPerRun: 3000,
    reason:
      "The claim moves each due link's next check by key, and each changed link takes one fenced status update and one audit event; a pulled link adds the version owner's writes for one document version. Sixty pages per written row cover the heap and indexes of those tables. The 25-link batch, five of them changed and pulled back in sync, measured 35 pages per row beside 1,000 synced links and 36 beside 10,000.",
  },
  reason:
    "The claim reads due synced links through the partial due index, then the member's links by key while the member's matter access is held; a pull checks that access again and reads its document's edit sessions and current file by key. Links not yet due stay outside the index range, so the measured 25-link batch, five of them changed and pulled back in sync, read 679 pages beside 1,000 synced links and 594 beside 10,000; 1,000 pages leaves more than 45% headroom over the larger for production-height indexes.",
} as const satisfies ReadBudget;
