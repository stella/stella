import type { ReadBudget } from "../read-budget-definition";

export default {
  surface: "scheduled-job",
  reads: { pages: 2048 },
  writes: {
    pagesPerWrittenRow: 30,
    ceilingPagesPerRun: 8192,
    reason:
      "Thirty pages per row cover the queue primary key, heap and signal indexes. The run can acknowledge 256 queue rows, leaving 512 pages for a citation cursor or signal and event writes.",
  },
  reason:
    "One page checks 256 work keys against the citation index. Six pages per key cover index descent and heap access, leaving 512 pages for the queue scan and one citing batch.",
} as const satisfies ReadBudget;
